package android.javax.sdp;

import java.util.Vector;

public interface SessionDescription {
    /** The media sections, in order. */
    Vector<MediaDescription> getMediaDescriptions(boolean create);
}
