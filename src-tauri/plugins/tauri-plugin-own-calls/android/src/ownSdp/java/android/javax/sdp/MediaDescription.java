package android.javax.sdp;

import android.gov.nist.javax.sdp.fields.AttributeField;
import java.util.Vector;

public interface MediaDescription {
    Media getMedia();

    Vector<AttributeField> getAttributes(boolean create);

    /** The value of the first attribute of that name; empty for one without a value, null for none. */
    String getAttribute(String name);

    void addAttribute(AttributeField attribute);
}
