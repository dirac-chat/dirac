package chat.dirac

import java.io.DataInputStream
import java.io.EOFException
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.RandomAccessFile
import java.io.UTFDataFormatException
import java.nio.file.Files
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.util.TreeMap
import java.util.UUID
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.ReceiveChannel

/**
 * Where a push waits its turn: an account's pushes that only count, apart
 * from the ones that may say something. One of each is with the backend at a
 * time, and the second kind never waits for the first.
 */
internal data class DiracLane(val tag: String, val counts: Boolean)

internal data class DiracPendingPush(
    val key: String,
    val payload: DiracPushPayload,
    val highPriority: Boolean,
    val receivedAt: Long,
    /**
     * For a catch-up marker: the rooms whose oldest alerts it stands for,
     * each with how many (at most [DiracPendingPushes.ROOM_CATCH_UP]), or
     * [DiracPendingPushes.EVERY_ROOM] alone for every room.
     */
    val catchUp: Map<String, Int>? = null,
) {
    /** A count-only push saying that nothing of the account is unread. */
    val isClear: Boolean get() = catchUp == null && payload.eventId == null && payload.unread == 0

    /**
     * A count-only push saying that the count changed: something may have
     * been read on another device, and the backend looks for what.
     */
    val isCount: Boolean get() =
        catchUp == null && payload.eventId == null && payload.unread != null && payload.unread > 0

    /** Another device of the account asks to look for its verification request. */
    val isWake: Boolean get() = catchUp == null && payload.isWake

    /** Alerts of the account collapsed into one: the backend catches up. */
    val isCatchUp: Boolean get() = catchUp != null

    val isEvent: Boolean get() = catchUp == null && payload.eventId != null

    /** It may have told something of the one account it names. */
    val tellsOfAccount: Boolean get() =
        isEvent || (isCatchUp && payload.tag != DiracPendingPushes.EVERY_ACCOUNT)

    val lane: DiracLane get() = DiracLane(payload.tag, isClear || isCount)
}

/** What recording a push came to: its record, and whether it is a new one. */
internal data class DiracRecorded(val push: DiracPendingPush, val added: Boolean)

/**
 * The pushes that reached this device and are not yet retired, in arrival
 * order, in one journal file: one line per record added or retired, synced
 * to disk before the call returns. A record goes when the backend's outcome
 * retires it ([acknowledge]). What is owed is the user's knowledge that
 * unread messages exist, so each account keeps at most [ACCOUNT_ALERTS]
 * alerts: beyond them its oldest collapse into one catch-up marker, for
 * which the backend announces what is still unread in those rooms. A clear
 * is never collapsed; no account's alerts touch another's. A changed count
 * asks for a look at what was read since, so one waits at most. Neither a
 * clear nor a changed count ever holds up an alert ([ready]).
 */
internal class DiracPendingPushes(private val journal: File, private val legacy: File? = null) {
    // All callers share one store in the app process. The key provides FIFO
    // order and the random suffix identifies retries in debug diagnostics.
    private var sequence = 0L
    // Each account's records by key, read from the journal once per process.
    private var accounts: MutableMap<String, TreeMap<String, DiracPendingPush>>? = null
    private val news = Channel<Unit>(Channel.CONFLATED)
    /** Says that a push was recorded since it was last asked. */
    val arrivals: ReceiveChannel<Unit> get() = news
    // Keys with the backend now, whoever handed them over.
    private val handing = mutableSetOf<String>()
    // How often each live record failed in this process; not written down.
    private val failures = mutableMapOf<String, Int>()
    // Lines in the journal that no longer hold a live record.
    private var dead = 0
    // The journal could not be read for now (not corrupt): still owed.
    private var unreadable = false
    // Records of the earlier queue may still wait to be moved in.
    private var legacyPending = true

    /** Lines cut short or garbled, removed at load. */
    var removedAtLoad = 0
        private set

    @Synchronized
    fun record(payload: DiracPushPayload, highPriority: Boolean, receivedAt: Long): DiracRecorded {
        val accounts = loaded() ?: throw IOException("the push queue cannot be read for now")
        val queued = accounts[payload.tag]
        // The same event again (the count it carries may differ): its record,
        // waiting or with the backend, settles it either way.
        if (payload.eventId != null) {
            queued?.values?.firstOrNull {
                it.isEvent && it.payload.eventId == payload.eventId && it.payload.roomId == payload.roomId
            }?.let { return DiracRecorded(it, false) }
        } else if (payload.isWake) {
            // One not with the backend yet looks for every request.
            queued?.values?.firstOrNull { it.isWake && it.key !in handing }?.let {
                return DiracRecorded(it, false)
            }
        } else if (payload.unread != 0) {
            // What waits for its turn looks later than now, so it covers
            // this one; so does a clear that nothing came after.
            queued?.values?.firstOrNull { it.isCount && it.key !in handing }?.let {
                return DiracRecorded(it, false)
            }
            queued?.lastEntry()?.value?.takeIf { it.isClear && it.key !in handing }?.let {
                return DiracRecorded(it, false)
            }
        } else {
            // A clear waiting behind a waiting clear closes nothing more: the
            // first one is handled later than now, so it covers this one.
            queued?.lastEntry()?.value?.takeIf { it.isClear && it.key !in handing }?.let {
                return DiracRecorded(it, false)
            }
        }
        val push = DiracPendingPush(newKey(++sequence), payload, highPriority, receivedAt)
        append(listOf(addLine(push)))
        accounts.getOrPut(payload.tag) { TreeMap() }[push.key] = push
        news.trySend(Unit)
        if (push.isEvent) bound(payload.tag)
        // Collapses retire lines as acknowledgments do: the journal's size
        // follows the live records, handed over or not.
        compactIfWorth()
        return DiracRecorded(push, true)
    }

    /**
     * Firebase dropped the pushes it held for this phone (it holds a hundred
     * for one that is offline) and says no more than that: owed is a look at
     * every room of every account ([EVERY_ACCOUNT]), as one marker, until the
     * backend says which accounts there are ([split]). One that waits looks
     * later than now, so it covers this one.
     */
    @Synchronized
    fun recordDropped(receivedAt: Long): DiracRecorded {
        val accounts = loaded() ?: throw IOException("the push queue cannot be read for now")
        accounts[EVERY_ACCOUNT]?.values?.firstOrNull { it.key !in handing }?.let {
            return DiracRecorded(it, false)
        }
        val marker = DiracPendingPush(
            newKey(++sequence),
            DiracPushPayload(EVERY_ACCOUNT, null, null, null),
            false,
            receivedAt,
            mapOf(EVERY_ROOM to ROOM_CATCH_UP),
        )
        append(listOf(addLine(marker)))
        accounts.getOrPut(EVERY_ACCOUNT) { TreeMap() }[marker.key] = marker
        news.trySend(Unit)
        return DiracRecorded(marker, true)
    }

    /**
     * Puts a catch-up marker of its own for each account (`tags`) in the
     * place of the one for every account ([recordDropped]): from then on each
     * is owed, tried and retired by itself, whatever another comes to.
     */
    @Synchronized
    fun split(marker: DiracPendingPush, tags: List<String>) {
        val accounts = loaded() ?: throw IOException("the push queue cannot be read for now")
        val whole = accounts[EVERY_ACCOUNT] ?: return
        if (whole[marker.key] == null) return
        val markers = mutableListOf<DiracPendingPush>()
        val covered = mutableListOf<DiracPendingPush>()
        for (tag in tags.distinct()) {
            // One with the backend may have looked before the pushes came.
            val old = accounts[tag]?.values?.firstOrNull { it.isCatchUp && it.key !in handing }
            if (old?.catchUp?.containsKey(EVERY_ROOM) == true) continue
            if (old != null) covered.add(old)
            markers.add(DiracPendingPush(
                newKey(maxOf(marker.key, old?.key ?: "").substringBefore('-').toLong()),
                DiracPushPayload(tag, null, null, null),
                false,
                marker.receivedAt,
                mapOf(EVERY_ROOM to ROOM_CATCH_UP),
            ))
        }
        // The new ones first: a stop between the lines leaves a look twice,
        // never none.
        val gone = covered + marker
        append(markers.map(::addLine) + gone.map { "R\t${it.key}" })
        for (push in gone) {
            accounts[push.payload.tag]?.remove(push.key)
        }
        for (push in markers) {
            accounts.getOrPut(push.payload.tag) { TreeMap() }[push.key] = push
        }
        accounts.values.removeAll { it.isEmpty() }
        news.trySend(Unit)
        compactIfWorth()
    }

    // Keeps the account at ACCOUNT_ALERTS alerts: its oldest ones not with
    // the backend collapse into its catch-up marker, which takes the place
    // of the newest of them. The marker then never comes before a clear
    // that came after one of its alerts, and a catch-up judges every alert
    // by what is unread when it runs, so passing older clears loses nothing.
    private fun bound(tag: String) {
        val queued = loaded()?.get(tag) ?: return
        val over = queued.values.count { it.isEvent } - ACCOUNT_ALERTS
        if (over <= 0) return
        val collapsed = queued.values.filter { it.isEvent && it.key !in handing }.take(over)
        if (collapsed.isEmpty()) return
        val old = queued.values.firstOrNull { it.isCatchUp && it.key !in handing }
        val rooms = (old?.catchUp ?: emptyMap()).toMutableMap()
        if (EVERY_ROOM !in rooms) {
            for (push in collapsed) {
                val room = push.payload.roomId ?: continue
                rooms[room] = minOf(ROOM_CATCH_UP, (rooms[room] ?: 0) + 1)
            }
        }
        val everyRoom = EVERY_ROOM in rooms || rooms.size > CATCH_UP_ROOMS
        val newest = maxOf(collapsed.last().key, old?.key ?: "")
        val marker = DiracPendingPush(
            newKey(newest.substringBefore('-').toLong()),
            DiracPushPayload(tag, null, null, null),
            false,
            collapsed.last().receivedAt,
            if (everyRoom) mapOf(EVERY_ROOM to ROOM_CATCH_UP) else rooms,
        )
        // The marker first: a stop between the lines leaves alerts twice,
        // never none.
        val gone = collapsed + listOfNotNull(old)
        append(listOf(addLine(marker)) + gone.map { "R\t${it.key}" })
        gone.forEach { queued.remove(it.key) }
        queued[marker.key] = marker
        mergeClears(queued)
    }

    // Clears left side by side by a collapse: the first, still waiting,
    // covers the next.
    private fun mergeClears(queued: TreeMap<String, DiracPendingPush>) {
        var previous: DiracPendingPush? = null
        val merged = mutableListOf<DiracPendingPush>()
        for (push in queued.values) {
            if (push.isClear && previous?.isClear == true && previous.key !in handing) {
                merged.add(push)
            } else {
                previous = push
            }
        }
        if (merged.isEmpty()) return
        append(merged.map { "R\t${it.key}" })
        merged.forEach { queued.remove(it.key) }
    }

    @Synchronized
    fun hasPending(): Boolean =
        (loaded()?.isNotEmpty() ?: true) || (legacyPending && legacy?.exists() == true)

    @Synchronized
    fun size(): Int = loaded()?.values?.sumOf { it.size } ?: 0

    /**
     * What a catch-up marker asks of the backend: for each room, how many of
     * its newest messages to judge. A conversation shows its newest
     * [ROOM_CATCH_UP]; the account's alerts kept for the room are among
     * them, so only what they leave room for of the collapsed ones counts,
     * and a room they fill needs nothing. Null for every room.
     */
    @Synchronized
    fun catchUpRooms(marker: DiracPendingPush): Map<String, Int>? {
        val rooms = marker.catchUp ?: return emptyMap()
        if (EVERY_ROOM in rooms) return null
        val kept = loaded()?.get(marker.payload.tag)?.values.orEmpty().filter { it.isEvent }
        return rooms.mapNotNull { (room, collapsed) ->
            val alerts = kept.count { it.payload.roomId == room }
            if (alerts >= ROOM_CATCH_UP) null else room to minOf(ROOM_CATCH_UP, alerts + collapsed)
        }.toMap()
    }

    /** Every live record, oldest first (diagnostics and tests). */
    @Synchronized
    fun all(): List<DiracPendingPush> = loaded()?.values?.flatMap { it.values }?.sortedBy { it.key }.orEmpty()

    /**
     * The next push to hand over in each lane that has none with the backend
     * now (`busy`), those that only count last, else oldest first.
     *
     * What may say something goes in the order it came, always within a
     * room. A room with pushes that failed ([failed]) goes behind the
     * account's others, and an account behind the others, so that one whose
     * pushes take all their time and fail leaves the rest of the run to them.
     * It waits for nothing: one in `skipped` (tried in this run already) lets the next
     * go, and a clear or a changed count before it, waiting, with the
     * backend or failed, is no reason to wait. The backend asks what is
     * unread when it handles a clear, so one that goes late closes nothing
     * that came after it and is still unread.
     *
     * A clear does wait until every earlier push of its account that may say
     * something was tried in this run (one that failed holds it no longer),
     * so that it also closes what they showed. A changed count goes when
     * nothing else of the account is left to try.
     */
    @Synchronized
    fun ready(busy: Set<DiracLane>, skipped: Set<String>): List<DiracPendingPush> =
        loaded().orEmpty().flatMap { (tag, queued) ->
            val untried = queued.values.filter { it.key !in skipped }
            val oldest = untried.firstOrNull { !it.lane.counts }
            val rooms = queued.values.groupBy { it.payload.roomId }.mapValues { failuresOf(it.value) }
            val says = untried.filter { !it.lane.counts }.minWithOrNull(compareBy(
                // One that names no room keeps its place: a catch-up tells
                // what came before the rest of its rooms. One waits at most.
                { if (it.payload.roomId == null) 0 else rooms[it.payload.roomId] },
                { it.key },
            ))
            val clear = untried.firstOrNull { it.isClear }
            val counts = when {
                clear != null -> clear.takeIf { oldest == null || it.key < oldest.key }
                oldest == null -> untried.firstOrNull { it.isCount }
                else -> null
            }
            listOfNotNull(
                says?.takeIf { DiracLane(tag, false) !in busy },
                counts?.takeIf { DiracLane(tag, true) !in busy },
            )
        }.sortedWith(compareBy(
            { it.lane.counts },
            { push -> failuresOf(accounts?.get(push.payload.tag)?.values.orEmpty().filter { it.lane == push.lane }) },
            { it.key },
        ))

    private fun failuresOf(pushes: Collection<DiracPendingPush>): Int = pushes.sumOf { failures[it.key] ?: 0 }

    /**
     * Handing the push over came to nothing this time; it stays owed. Whether
     * to try it once more in the same run: after its first failure, when
     * later pushes of its room (of any room, for a catch-up) wait, so that
     * they are not told before it. One that fails again lets them go.
     */
    @Synchronized
    fun failed(push: DiracPendingPush): Boolean {
        val times = failures.merge(push.key, 1, Int::plus)
        val live = loaded().orEmpty().values.flatMapTo(mutableSetOf()) { it.keys }
        failures.keys.retainAll(live)
        return times == 1 && (push.isEvent || push.isCatchUp) && loaded()?.get(push.payload.tag)?.values.orEmpty()
            .any { it.isEvent && it.key > push.key && (push.isCatchUp || it.payload.roomId == push.payload.roomId) }
    }

    @Synchronized
    fun acknowledge(push: DiracPendingPush) {
        val accounts = loaded() ?: return
        val queued = accounts[push.payload.tag] ?: return
        if (queued[push.key] == null) return
        append(listOf("R\t${push.key}"))
        queued.remove(push.key)
        if (queued.isEmpty()) accounts.remove(push.payload.tag)
        compactIfWorth()
    }

    /** The push is with the backend from now on, or no longer ([handed]). */
    @Synchronized
    fun handing(key: String) {
        handing.add(key)
    }

    @Synchronized
    fun handed(key: String) {
        handing.remove(key)
    }

    private fun newKey(sequence: Long) = "${sequence.toString().padStart(19, '0')}-${UUID.randomUUID()}"

    private fun append(lines: List<String>) {
        journal.parentFile?.let { Files.createDirectories(it.toPath()) }
        FileOutputStream(journal, true).use { stream ->
            stream.write(lines.joinToString("") { "$it\n" }.toByteArray(Charsets.UTF_8))
            stream.flush()
            stream.fd.sync()
        }
        dead += lines.count { it.startsWith("R\t") } * 2
    }

    // Rewrites the journal with the live records once dead lines are most of
    // it: a new file, synced, renamed over the old one.
    private fun compactIfWorth() {
        val live = loaded()?.values?.sumOf { it.size } ?: return
        if (dead < COMPACT_AFTER || dead < live * 2) return
        val temporary = File(journal.path + ".tmp")
        try {
            FileOutputStream(temporary).use { stream ->
                stream.write(all().joinToString("") { "${addLine(it)}\n" }.toByteArray(Charsets.UTF_8))
                stream.flush()
                stream.fd.sync()
            }
            Files.move(temporary.toPath(), journal.toPath(), ATOMIC_MOVE)
            dead = 0
        } finally {
            temporary.delete()
        }
    }

    private fun loaded(): MutableMap<String, TreeMap<String, DiracPendingPush>>? {
        accounts?.let {
            importLegacy(it)
            return it
        }
        val found = mutableMapOf<String, TreeMap<String, DiracPendingPush>>()
        val bytes = try {
            if (journal.exists()) journal.readBytes() else ByteArray(0)
        } catch (_: IOException) {
            // Perhaps for now only: kept, and read again at the next use.
            unreadable = true
            return null
        }
        unreadable = false
        val complete = bytes.lastIndexOf('\n'.code.toByte()) + 1
        if (complete < bytes.size) {
            // A line cut short by a stop while it was written: it was never
            // confirmed as recorded. Cut away, so that the next line starts
            // fresh.
            RandomAccessFile(journal, "rw").use { it.setLength(complete.toLong()) }
            removedAtLoad += 1
        }
        var lines = 0
        for (line in String(bytes, 0, complete, Charsets.UTF_8).split('\n')) {
            if (line.isEmpty()) continue
            lines += 1
            val fields = line.split('\t')
            when {
                fields[0] == "R" && fields.size == 2 ->
                    found.values.forEach { it.remove(fields[1]) }
                fields[0] == "A" || fields[0] == "C" -> {
                    val push = parse(fields)
                    if (push == null) {
                        removedAtLoad += 1
                        continue
                    }
                    found.getOrPut(push.payload.tag) { TreeMap() }[push.key] = push
                    sequence = maxOf(sequence, push.key.substringBefore('-').toLong())
                }
                else -> removedAtLoad += 1
            }
        }
        found.values.removeAll { it.isEmpty() }
        accounts = found
        dead = lines - found.values.sumOf { it.size }
        importLegacy(found)
        return found
    }

    // Records of the earlier queue, one file each, moved into the journal:
    // each file goes once its record is in the journal. One that cannot be
    // read for now (or a folder that cannot be listed) stays, and the move
    // is tried again at the next use; only a record cut short or garbled is
    // dropped.
    private fun importLegacy(into: MutableMap<String, TreeMap<String, DiracPendingPush>>) {
        val folder = legacy ?: return
        if (!legacyPending) return
        if (!folder.exists()) {
            legacyPending = false
            return
        }
        val files = folder.listFiles() ?: return
        var left = false
        for (file in files.sortedBy { it.name }) {
            if (!file.name.matches(legacyName)) {
                file.delete()
                continue
            }
            val old = try {
                readLegacy(file)
            } catch (_: CorruptLegacy) {
                file.delete()
                continue
            } catch (_: IOException) {
                left = true
                continue
            }
            val queued = into[old.payload.tag]
            val already = queued?.values?.any {
                it.isEvent == old.isEvent && it.payload.eventId == old.payload.eventId &&
                    it.payload.roomId == old.payload.roomId && it.payload.unread == old.payload.unread
            } == true
            if (!already) {
                val push = old.copy(key = newKey(++sequence))
                append(listOf(addLine(push)))
                into.getOrPut(push.payload.tag) { TreeMap() }[push.key] = push
            }
            if (!file.delete()) left = true
        }
        if (!left) {
            folder.delete()
            legacyPending = false
        }
    }

    private class CorruptLegacy : IOException()

    private fun readLegacy(file: File): DiracPendingPush =
        DataInputStream(file.inputStream().buffered()).use { data ->
            try {
                val payload = DiracPushPayload(
                    data.readUTF(), data.readUTF().ifEmpty { null }, data.readUTF().ifEmpty { null },
                    data.readInt().takeUnless { it == -1 },
                )
                DiracPendingPush(file.name, payload, data.readBoolean(), data.readLong())
            } catch (_: EOFException) {
                throw CorruptLegacy()
            } catch (_: UTFDataFormatException) {
                throw CorruptLegacy()
            }
        }

    private fun addLine(push: DiracPendingPush): String {
        val p = push.payload
        return if (push.catchUp != null) {
            val rooms = push.catchUp.entries.joinToString(",") { "${it.value}=${encode(it.key)}" }
            listOf("C", push.key, encode(p.tag), rooms, if (push.highPriority) "1" else "0", push.receivedAt.toString())
        } else {
            listOf("A", push.key, encode(p.tag), encode(p.roomId.orEmpty()), encode(p.eventId.orEmpty()),
                p.unread?.toString() ?: "-", if (push.highPriority) "1" else "0", push.receivedAt.toString())
        }.joinToString("\t")
    }

    private fun parse(fields: List<String>): DiracPendingPush? = try {
        if (!fields[1].matches(keyName)) null
        else if (fields[0] == "C" && fields.size == 6) {
            val rooms = fields[3].split(',').filter { it.isNotEmpty() }.associate { entry ->
                val (count, room) = entry.split('=', limit = 2)
                decode(room) to count.toInt()
            }
            val tag = decode(fields[2])
            if (tag.isBlank() || rooms.isEmpty()) null
            else DiracPendingPush(fields[1], DiracPushPayload(tag, null, null, null),
                fields[4] == "1", fields[5].toLong(), rooms)
        } else if (fields[0] == "A" && fields.size == 8) {
            DiracPushPayload.fromFields(
                decode(fields[2]), decode(fields[3]).ifEmpty { null }, decode(fields[4]).ifEmpty { null },
                fields[5].takeUnless { it == "-" }?.toInt(),
                wake = fields[4].isEmpty() && fields[5] == "-",
            )?.let { DiracPendingPush(fields[1], it, fields[6] == "1", fields[7].toLong()) }
        } else null
    } catch (_: RuntimeException) {
        null
    }

    companion object {
        /**
         * Alerts kept per account. Android shows at most 50 notifications of
         * an app at a time and drops further ones, so more alerts of one
         * account could never all be on screen at once.
         */
        const val ACCOUNT_ALERTS = 50

        /** Messages a conversation notification shows at most (Android keeps 25). */
        const val ROOM_CATCH_UP = 25

        /** Rooms a marker names before it stands for every room. */
        const val CATCH_UP_ROOMS = 50

        const val EVERY_ROOM = "*"

        /**
         * In a marker, the tag that stands for every account until the marker
         * is [split]; no account's own, which are letters and digits.
         */
        const val EVERY_ACCOUNT = "*"

        private const val COMPACT_AFTER = 256
        private val keyName = Regex("[0-9]{19}-[a-f0-9-]{36}")
        private val legacyName = keyName

        private fun encode(value: String) = buildString {
            for (c in value) {
                when (c) {
                    '%', '\t', '\n', '\r', ',', '=' -> append('%').append("%02X".format(c.code))
                    else -> append(c)
                }
            }
        }

        private fun decode(value: String): String {
            if ('%' !in value) return value
            val out = StringBuilder()
            var i = 0
            while (i < value.length) {
                if (value[i] == '%') {
                    out.append(value.substring(i + 1, i + 3).toInt(16).toChar())
                    i += 3
                } else {
                    out.append(value[i++])
                }
            }
            return out.toString()
        }
    }
}
