package android.gov.nist.javax.sdp.fields;

import android.gov.nist.core.NameValue;

/** One a= line (see android.javax.sdp.SdpFactory). */
public final class AttributeField {
    private String name = "";
    private String value;

    public static AttributeField read(String line) {
        AttributeField attribute = new AttributeField();
        int colon = line.indexOf(':');
        attribute.name = line.substring(2, colon < 0 ? line.length() : colon);
        attribute.value = colon < 0 ? null : line.substring(colon + 1);
        return attribute;
    }

    public NameValue getAttribute() {
        return new NameValue(name);
    }

    public void setName(String name) {
        this.name = name;
    }

    /** Null for an attribute that is only a name. */
    public String getValue() {
        return value;
    }

    public void setValue(String value) {
        this.value = value;
    }

    public String encode() {
        return "a=" + name + (value == null ? "" : ":" + value) + "\r\n";
    }
}
