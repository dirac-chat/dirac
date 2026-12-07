package chat.dirac

import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.util.UUID

internal data class DiracPendingPush(
    val key: String,
    val payload: DiracPushPayload,
    val highPriority: Boolean,
    val receivedAt: Long,
    val failures: Int = 0,
)

internal class DiracPendingPushes(private val directory: File) {
    // All callers share one store in the app process. The filename provides
    // FIFO order and the random suffix identifies retries in debug diagnostics.
    private var sequence = 0L

    @Synchronized
    fun record(payload: DiracPushPayload, highPriority: Boolean, receivedAt: Long): DiracPendingPush {
        Files.createDirectories(directory.toPath())
        if (sequence == 0L) {
            sequence = files().lastOrNull()?.name?.substringBefore('-')?.toLong() ?: 0L
        }
        val key = "${(++sequence).toString().padStart(19, '0')}-${UUID.randomUUID()}"
        return DiracPendingPush(key, payload, highPriority, receivedAt).also(::write)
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
                data.writeInt(push.failures)
                data.flush()
                stream.fd.sync()
            }
            Files.move(temporary.toPath(), recordFile(push).toPath(), ATOMIC_MOVE)
        } finally {
            temporary.delete()
        }
    }

    @Synchronized
    fun hasPending(): Boolean = files().isNotEmpty()

    @Synchronized
    fun wave(limit: Int, excluded: Set<String>): List<DiracPendingPush> {
        val tags = excluded.toMutableSet()
        return files().asSequence().map(::read).filter { tags.add(it.payload.tag) }.take(limit).toList()
    }

    @Synchronized
    fun acknowledge(push: DiracPendingPush) {
        Files.deleteIfExists(recordFile(push).toPath())
    }

    @Synchronized
    fun recordFailure(push: DiracPendingPush, limit: Int): Boolean {
        val failures = push.failures + 1
        if (failures >= limit) {
            acknowledge(push)
            return false
        }
        write(push.copy(failures = failures))
        return true
    }

    private fun recordFile(push: DiracPendingPush) = File(directory, push.key)

    private fun files(): List<File> =
        directory.listFiles { file -> file.name.matches(recordName) }?.sortedBy { it.name }.orEmpty()

    private fun read(file: File): DiracPendingPush =
        DataInputStream(file.inputStream().buffered()).use { data ->
            val payload = DiracPushPayload(
                data.readUTF(), data.readUTF().ifEmpty { null }, data.readUTF().ifEmpty { null },
                data.readInt().takeUnless { it == -1 },
            )
            DiracPendingPush(file.name, payload, data.readBoolean(), data.readLong(), data.readInt())
        }

    private companion object {
        val recordName = Regex("[0-9]{19}-[a-f0-9-]{36}")
    }
}
