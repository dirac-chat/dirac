package android.javax.sdp;

import android.gov.nist.javax.sdp.fields.AttributeField;
import java.util.ArrayList;
import java.util.List;
import java.util.Vector;

/** A session description as its lines: those before the first media section, and each section's. */
final class SdpText implements SessionDescription {
    private final List<String> head = new ArrayList<>();
    private final Vector<MediaDescription> sections = new Vector<>();

    SdpText(String text) {
        Section section = null;
        for (String line : text.split("\r?\n")) {
            if (line.startsWith("m=")) {
                section = new Section(line);
                sections.add(section);
            } else if (section != null) {
                section.add(line);
            } else {
                head.add(line);
            }
        }
    }

    @Override
    public Vector<MediaDescription> getMediaDescriptions(boolean create) {
        return sections;
    }

    @Override
    public String toString() {
        StringBuilder text = new StringBuilder();
        for (String line : head) text.append(line).append("\r\n");
        for (MediaDescription section : sections) text.append(section);
        return text.toString();
    }

    private static final class Section implements MediaDescription {
        /** Each a line, or the attribute read from one. */
        private final List<Object> lines = new ArrayList<>();
        private final String type;

        Section(String first) {
            lines.add(first);
            type = first.substring(2).split(" ", 2)[0];
        }

        void add(String line) {
            lines.add(line.startsWith("a=") ? AttributeField.read(line) : line);
        }

        @Override
        public Media getMedia() {
            return () -> type;
        }

        @Override
        public Vector<AttributeField> getAttributes(boolean create) {
            Vector<AttributeField> found = new Vector<>();
            for (Object line : lines) {
                if (line instanceof AttributeField) found.add((AttributeField) line);
            }
            return found;
        }

        @Override
        public String getAttribute(String name) {
            for (AttributeField attribute : getAttributes(true)) {
                if (attribute.getAttribute().getName().equals(name)) {
                    return attribute.getValue() == null ? "" : attribute.getValue();
                }
            }
            return null;
        }

        @Override
        public void addAttribute(AttributeField attribute) {
            lines.add(attribute);
        }

        @Override
        public String toString() {
            StringBuilder text = new StringBuilder();
            for (Object line : lines) {
                text.append(line instanceof AttributeField ? ((AttributeField) line).encode() : line + "\r\n");
            }
            return text.toString();
        }
    }
}
