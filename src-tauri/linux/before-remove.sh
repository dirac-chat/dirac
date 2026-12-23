#!/bin/sh
# Before the deb or rpm package is removed (not before an update), every user
# of this computer who has a certificate for the app's browser tabs has it
# taken out of their browsers' list, by the app itself and as that user
# (src/desktop.rs, REMOVE_CERTIFICATE). Nothing here fails the removal. The test
# app's packages have no such script: rpm would not tell it whose it is.

case "$1" in
  remove | 0) ;; # deb, rpm
  *) exit 0 ;;
esac

getent passwd | while IFS=: read -r user _ uid _ _ home _; do
  [ -d "$home/.local/share/chat.dirac/browser-certificate" ] || continue
  # In a session of its own, so without the terminal the removal runs in.
  setsid -w runuser -u "$user" -- env -i HOME="$home" PATH=/usr/bin:/bin \
    XDG_RUNTIME_DIR="/run/user/$uid" \
    DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" \
    timeout 30 /usr/bin/Dirac --remove-browser-certificate < /dev/null > /dev/null 2>&1 || true
done
exit 0
