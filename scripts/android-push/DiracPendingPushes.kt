package chat.dirac

import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.EOFException
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.UTFDataFormatException
import java.nio.file.Files
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.util.TreeMap
import java.util.UUID

internal data class DiracPendingPush(
    val key: String,
    val payload: DiracPushPayload,
    val highPriority: Boolean,
    val receivedAt: Long,
) {
    /** A count-only push saying that nothing of the account is unread. */
    val isClear: Boolean get() = payload.eventId == null
}

/** What recording a push came to: its record, and whether it is a new one. */
internal data class DiracRecorded(val push: DiracPendingPush, val added: Boolean)

/**
 * The pushes that reached this device and are not yet retired, one file each,
 * in arrival order. A record goes only when the backend's outcome retires it
 * ([acknowledge]); nothing here drops one that is still owed. The disk stays
 * bounded by what is owed: a push already queued (the same event, or a clear
 * right behind a clear still waiting) adds no record.
 */
internal class DiracPendingPushes(private val directory: File) {
    // All callers share one store in the app process. The filename provides
    // FIFO order and the random suffix identifies retries in debug diagnostics.
    private var sequence = 0L
    // Each account's records by key, read from disk once per process.
    private var accounts: MutableMap<String, TreeMap<String, DiracPendingPush>>? = null
    // Keys with the backend now, whoever handed them over.
    private val handing = mutableSetOf<String>()
    // Record files that could not be read yet (not corrupt): still owed.
    private val unreadable = mutableSetOf<String>()

    /** Records cut short or garbled, or left half written, removed at load. */
    var removedAtLoad = 0
        private set

    @Synchronized
    fun record(payload: DiracPushPayload, highPriority: Boolean, receivedAt: Long): DiracRecorded {
        val queued = loaded()[payload.tag]
        // The same event again (the count it carries may differ): its record,
        // waiting or with the backend, settles it either way.
        if (payload.eventId != null) {
            queued?.values?.firstOrNull {
                it.payload.eventId == payload.eventId && it.payload.roomId == payload.roomId
            }?.let { return DiracRecorded(it, false) }
        } else {
            // A clear waiting behind a waiting clear closes nothing more: the
            // first one is handled later than now, so it covers this one.
            queued?.lastEntry()?.value?.takeIf { it.isClear && it.key !in handing }?.let {
                return DiracRecorded(it, false)
            }
        }
        Files.createDirectories(directory.toPath())
        val key = "${(++sequence).toString().padStart(19, '0')}-${UUID.randomUUID()}"
        val push = DiracPendingPush(key, payload, highPriority, receivedAt)
        write(push)
        loaded().getOrPut(payload.tag) { TreeMap() }[key] = push
        return DiracRecorded(push, true)
    }

    private fun write(push: DiracPendingPush) {
        val temporary = File(directory, "${push.key}.tmp")
        try {
            FileOutputStream(temporary).use { stream ->
                val data = DataOutputStream(stream)
                data.writeUTF(push.payload.tag)
                data.writeUTF(push.payload.roomId.orEmpty())
                data.writeUTF(push.payload.eventId.orEmpty())
                data.writeInt(push.payload.unread ?: -1)
                data.writeBoolean(push.highPriority)
                data.writeLong(push.receivedAt)
                // Formerly a failure count; failures no longer retire a record.
                data.writeInt(0)
                data.flush()
                stream.fd.sync()
            }
            Files.move(temporary.toPath(), recordFile(push).toPath(), ATOMIC_MOVE)
        } finally {
            temporary.delete()
        }
    }

    @Synchronized
    fun hasPending(): Boolean = loaded().isNotEmpty() || unreadable.isNotEmpty()

    @Synchronized
    fun size(): Int = loaded().values.sumOf { it.size }

    /**
     * The next push to hand over of each account that has none with the
     * backend now (`busy`), oldest first. Within an account the pushes keep
     * their order around clears: event pushes between two clears do not wait
     * for each other, so one in `skipped` (tried in this run already) lets the
     * next go; a clear waits for every earlier record of its account, and
     * every later record waits for it.
     */
    @Synchronized
    fun ready(busy: Set<String>, skipped: Set<String>): List<DiracPendingPush> =
        loaded().filterKeys { it !in busy }.values.mapNotNull { queued ->
            var first = true
            for (push in queued.values) {
                if (push.isClear) return@mapNotNull push.takeIf { first && it.key !in skipped }
                if (push.key !in skipped) return@mapNotNull push
                first = false
            }
            null
        }.sortedBy { it.key }

    @Synchronized
    fun acknowledge(push: DiracPendingPush) {
        Files.deleteIfExists(recordFile(push).toPath())
        loaded()[push.payload.tag]?.let { queued ->
            queued.remove(push.key)
            if (queued.isEmpty()) loaded().remove(push.payload.tag)
        }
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

    private fun recordFile(push: DiracPendingPush) = File(directory, push.key)

    private fun loaded(): MutableMap<String, TreeMap<String, DiracPendingPush>> {
        accounts?.let { found ->
            // Records a read error kept out: tried again at every use.
            if (unreadable.isNotEmpty()) unreadable.toList().forEach { load(File(directory, it), found) }
            return found
        }
        val found = mutableMapOf<String, TreeMap<String, DiracPendingPush>>()
        directory.listFiles()?.forEach { file ->
            when {
                file.name.matches(recordName) -> load(file, found)
                // Written by a process that stopped before renaming it: the
                // push it held was never confirmed as recorded.
                file.name.endsWith(".tmp") -> if (file.delete()) removedAtLoad += 1
            }
        }
        accounts = found
        return found
    }

    private fun load(file: File, into: MutableMap<String, TreeMap<String, DiracPendingPush>>) {
        val push = try {
            read(file)
        } catch (_: CorruptRecord) {
            // Cut short or garbled: nothing could ever hand it over. A record
            // is renamed into place whole, so only a failing disk does this.
            unreadable.remove(file.name)
            if (file.delete()) removedAtLoad += 1
            return
        } catch (_: IOException) {
            // Perhaps for now only (the file is renamed into place whole):
            // kept, and read again later.
            if (file.exists()) unreadable.add(file.name) else unreadable.remove(file.name)
            return
        }
        unreadable.remove(file.name)
        into.getOrPut(push.payload.tag) { TreeMap() }[push.key] = push
        sequence = maxOf(sequence, file.name.substringBefore('-').toLong())
    }

    private class CorruptRecord : IOException()

    private fun read(file: File): DiracPendingPush =
        DataInputStream(file.inputStream().buffered()).use { data ->
            try {
                val payload = DiracPushPayload(
                    data.readUTF(), data.readUTF().ifEmpty { null }, data.readUTF().ifEmpty { null },
                    data.readInt().takeUnless { it == -1 },
                )
                val push = DiracPendingPush(file.name, payload, data.readBoolean(), data.readLong())
                data.readInt()
                if (payload.tag.isBlank() || data.read() != -1) throw CorruptRecord()
                push
            } catch (_: EOFException) {
                throw CorruptRecord()
            } catch (_: UTFDataFormatException) {
                throw CorruptRecord()
            }
        }

    private companion object {
        val recordName = Regex("[0-9]{19}-[a-f0-9-]{36}")
    }
}
