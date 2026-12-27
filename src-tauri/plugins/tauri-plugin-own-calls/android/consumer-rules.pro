# Rust calls these by name.
-keep class chat.dirac.owncalls.OwnCallNative { *; }
-keep class chat.dirac.owncalls.OwnCallNative$Hears { *; }
-keep class * implements chat.dirac.owncalls.OwnCallNative$Hears { *; }
# CallMedia reads this field: LiveKit has no other way to its cryptors.
-keepclassmembers class io.livekit.android.e2ee.E2EEManager {
  *** frameCryptors;
}
# And these: whether its signalling is there, or on its way back.
-keepclassmembers class io.livekit.android.room.Room {
  *** engine;
}
-keepclassmembers class io.livekit.android.room.RTCEngine {
  *** reconnectingJob;
}
# LiveKit's own rules miss what its SDP parser refers to and Android has not.
-dontwarn android.gov.nist.**
-dontwarn android.javax.sip.**
-dontwarn org.apache.log4j.**
