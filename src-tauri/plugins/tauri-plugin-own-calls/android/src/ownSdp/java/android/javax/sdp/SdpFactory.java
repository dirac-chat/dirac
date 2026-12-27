package android.javax.sdp;

/**
 * Dirac's own stand-in for the six SDP types LiveKit's Android library calls,
 * so that the archive javax.sip:android-jain-sip-ri can stay out of the app.
 * Written from those calls and RFC 8866 alone: a description is its lines, of
 * which only the attributes (a=) can be read, changed and added to.
 */
public final class SdpFactory {
    private SdpFactory() {}

    public static SdpFactory getInstance() {
        return new SdpFactory();
    }

    public SessionDescription createSessionDescription(String text) {
        return new SdpText(text);
    }
}
