package chat.dirac.calls

import java.security.MessageDigest
import org.gradle.api.DefaultTask
import org.gradle.api.GradleException
import org.gradle.api.file.ConfigurableFileCollection
import org.gradle.api.provider.MapProperty
import org.gradle.api.tasks.Input
import org.gradle.api.tasks.InputFiles
import org.gradle.api.tasks.PathSensitive
import org.gradle.api.tasks.PathSensitivity
import org.gradle.api.tasks.TaskAction

/** Fails unless `libraries` are exactly the files `pinned` names, by name and SHA-256. */
abstract class CheckPinnedLibraries : DefaultTask() {
    @get:InputFiles
    @get:PathSensitive(PathSensitivity.NAME_ONLY)
    abstract val libraries: ConfigurableFileCollection

    @get:Input
    abstract val pinned: MapProperty<String, String>

    @TaskAction
    fun check() {
        val found = libraries.files.associate { file ->
            val digest = MessageDigest.getInstance("SHA-256").digest(file.readBytes())
            file.name to digest.joinToString("") { "%02x".format(it) }
        }
        if (found != pinned.get()) {
            throw GradleException(
                "The call libraries are $found, not ${pinned.get()}: " +
                    "see scripts/prepare-android-own-calls.mjs before changing either",
            )
        }
    }
}
