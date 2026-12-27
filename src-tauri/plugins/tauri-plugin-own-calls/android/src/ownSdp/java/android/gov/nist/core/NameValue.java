package android.gov.nist.core;

/** The name of an attribute (see android.javax.sdp.SdpFactory). */
public final class NameValue {
    private final String name;

    public NameValue(String name) {
        this.name = name;
    }

    public String getName() {
        return name;
    }
}
