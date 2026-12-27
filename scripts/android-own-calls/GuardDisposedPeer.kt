package chat.dirac.calls

import com.android.build.api.instrumentation.AsmClassVisitorFactory
import com.android.build.api.instrumentation.ClassContext
import com.android.build.api.instrumentation.ClassData
import com.android.build.api.instrumentation.InstrumentationParameters
import org.gradle.api.GradleException
import org.objectweb.asm.ClassVisitor
import org.objectweb.asm.Label
import org.objectweb.asm.MethodVisitor
import org.objectweb.asm.Opcodes

/**
 * Makes WebRTC's PeerConnection refuse what LiveKit asks of it after it was
 * disposed, which otherwise reads freed memory and ends the app
 * (scripts/prepare-android-own-calls.mjs says when to take this out).
 *
 * LiveKit makes these calls and dispose() on one thread, so a field that
 * dispose() sets first is enough. A refused call is logged and answers as a
 * failed one.
 */
abstract class GuardDisposedPeer : AsmClassVisitorFactory<InstrumentationParameters.None> {
    override fun isInstrumentable(classData: ClassData) = classData.className == PEER.replace('/', '.')

    override fun createClassVisitor(classContext: ClassContext, nextClassVisitor: ClassVisitor): ClassVisitor =
        Guard(instrumentationContext.apiVersion.get(), nextClassVisitor)

    private class Guard(api: Int, next: ClassVisitor) : ClassVisitor(api, next) {
        private val left = (REFUSED.keys + DISPOSE).toMutableSet()

        override fun visitMethod(
            access: Int, name: String, descriptor: String, signature: String?, exceptions: Array<out String>?,
        ): MethodVisitor? {
            val method = super.visitMethod(access, name, descriptor, signature, exceptions)
            val key = name + descriptor
            if (!left.remove(key)) return method
            return object : MethodVisitor(api, method) {
                override fun visitCode() {
                    super.visitCode()
                    if (key == DISPOSE) markDisposed() else refuseDisposed(name, REFUSED.getValue(key))
                }
            }
        }

        override fun visitEnd() {
            if (left.isNotEmpty()) throw GradleException("$PEER has no $left: scripts/prepare-android-own-calls.mjs does not fit it")
            super.visitField(Opcodes.ACC_PRIVATE or Opcodes.ACC_VOLATILE, FIELD, "Z", null, null)?.visitEnd()
            super.visitEnd()
        }
    }

    companion object {
        private const val PEER = "livekit/org/webrtc/PeerConnection"
        private const val OBSERVER = "livekit/org/webrtc/SdpObserver"
        private const val DESCRIPTION = "Llivekit/org/webrtc/SessionDescription;"
        private const val DISPOSE = "dispose()V"

        private const val FIELD = "diracDisposed"

        /** check-android-apk.mjs looks for it in the finished app. */
        private const val REASON = "PeerConnection was disposed"

        /** The guarded methods, with the observer's method that hears of the failure; none answers false. */
        private val REFUSED = mapOf(
            "addIceCandidate(Llivekit/org/webrtc/IceCandidate;)Z" to null,
            "createOffer(L$OBSERVER;Llivekit/org/webrtc/MediaConstraints;)V" to "onCreateFailure",
            "setLocalDescription(L$OBSERVER;$DESCRIPTION)V" to "onSetFailure",
            "setRemoteDescription(L$OBSERVER;$DESCRIPTION)V" to "onSetFailure",
        )

        private fun MethodVisitor.markDisposed() {
            visitVarInsn(Opcodes.ALOAD, 0)
            visitInsn(Opcodes.ICONST_1)
            visitFieldInsn(Opcodes.PUTFIELD, PEER, FIELD, "Z")
        }

        private fun MethodVisitor.refuseDisposed(method: String, failure: String?) {
            val alive = Label()
            visitVarInsn(Opcodes.ALOAD, 0)
            visitFieldInsn(Opcodes.GETFIELD, PEER, FIELD, "Z")
            visitJumpInsn(Opcodes.IFEQ, alive)
            visitLdcInsn("dirac")
            visitLdcInsn("$REASON: $method")
            visitMethodInsn(Opcodes.INVOKESTATIC, "android/util/Log", "w", "(Ljava/lang/String;Ljava/lang/String;)I", false)
            visitInsn(Opcodes.POP)
            if (failure == null) {
                visitInsn(Opcodes.ICONST_0)
                visitInsn(Opcodes.IRETURN)
            } else {
                visitVarInsn(Opcodes.ALOAD, 1)
                visitLdcInsn(REASON)
                visitMethodInsn(Opcodes.INVOKEINTERFACE, OBSERVER, failure, "(Ljava/lang/String;)V", true)
                visitInsn(Opcodes.RETURN)
            }
            visitLabel(alive)
        }
    }
}
