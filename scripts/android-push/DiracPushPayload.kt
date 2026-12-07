package chat.dirac

import org.json.JSONException
import org.json.JSONObject

internal data class DiracPushPayload(
    val tag: String,
    val roomId: String?,
    val eventId: String?,
    val unread: Int?,
) {
    companion object {
        fun fromFields(tag: String?, roomId: String?, eventId: String?, unread: Int?): DiracPushPayload? {
            if (tag.isNullOrBlank() || (unread != null && unread < 0)) {
                return null
            }
            if (roomId != null && roomId.isBlank()) return null
            if (eventId == null && unread != 0) return null
            if (eventId != null && (eventId.isBlank() || roomId == null)) return null
            return DiracPushPayload(tag, roomId, eventId, unread)
        }

        fun fromFcm(data: Map<String, String>): DiracPushPayload? {
            if (data["v"] != "1") return null
            val payload = data["payload"] ?: return null
            val fields = try {
                JSONObject(payload)
            } catch (_: JSONException) {
                return null
            }
            val unread = when (val value = fields.opt("unread")) {
                null -> null
                is Int -> value
                else -> return null
            }
            for (key in listOf("room_id", "event_id")) {
                if (fields.has(key) && fields.opt(key) !is String) return null
            }
            return fromFields(
                fields.opt("tag") as? String,
                fields.opt("room_id") as? String,
                fields.opt("event_id") as? String,
                unread,
            )
        }
    }
}
