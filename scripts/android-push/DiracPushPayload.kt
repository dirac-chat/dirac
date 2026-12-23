package chat.dirac

import org.json.JSONException
import org.json.JSONObject

internal data class DiracPushPayload(
    val tag: String,
    val roomId: String?,
    val eventId: String?,
    val unread: Int?,
) {
    /**
     * Another device of the account asks this one to look for its
     * verification request; names no room, event or count.
     */
    val isWake: Boolean get() = eventId == null && unread == null

    companion object {
        fun fromFields(tag: String?, roomId: String?, eventId: String?, unread: Int?, wake: Boolean = false): DiracPushPayload? {
            if (tag.isNullOrBlank() || tag == DiracPendingPushes.EVERY_ACCOUNT ||
                (unread != null && unread < 0)
            ) {
                return null
            }
            if (wake) {
                if (roomId != null || eventId != null || unread != null) return null
                return DiracPushPayload(tag, null, null, null)
            }
            if (roomId != null && roomId.isBlank()) return null
            if (eventId == null && unread == null) return null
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
            val wake = fields.has("wake")
            if (wake && fields.opt("wake") != "verification") return null
            return fromFields(
                fields.opt("tag") as? String,
                fields.opt("room_id") as? String,
                fields.opt("event_id") as? String,
                unread,
                wake,
            )
        }
    }
}
