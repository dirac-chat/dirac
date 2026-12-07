# The backend calls DiracNotifications over JNI by name: a shrunk release
# build must keep it whole.
-keep class chat.dirac.notifications.DiracNotifications { *; }
