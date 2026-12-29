#!/bin/sh
# cpkg-installer's memboot: hakchi's memboot (reboot_kexec in /etc/preinit.d/b0050_boot),
# with one change. hakchi switches USB off after "umount -a -r", when /sys is
# already unmounted, so it never actually happens and the new kernel starts
# with the USB link still live; that is when consoles sometimes hang. Here USB is
# switched off while /sys is still there, and the log is closed before the
# filesystems are remounted read-only.
# Adapted from hakchi (https://github.com/madmonkey1907/hakchi), GPL version 3.
LOG=/var/lib/cpkg-installer/restart.log
exec >>"$LOG" 2>&1
echo "== memboot $(date), uptime $(cat /proc/uptime)"
source /etc/preinit
script_init
set -x

bootimg="$rootfs/boot/boot.img"
[ -f "$bootimg" ] || bootimg="$installpath/boot/boot.img"
if [ ! -f "$bootimg" ]; then
  bootimg="$temppath/boot.img"
  readBoot2 > "$bootimg" || exit 1
fi
isValidBootImage "$bootimg" || exit 1
mbHost=""; [ "$(usbMode)" = "host" ] && mbHost="$modname-usb-host"
cmdline="$(getCmdLine "$bootimg" | (grep -v "$modname-*shell"; echo "$modname-chainload $mbHost") | xargs)"
kexec -l -t zImage "$bootimg" "--command-line=$cmdline" --atags || exit 1

trap ":" HUP TERM
killall -q clovershell
service inetd stop
uistop

# USB off now, while /sys is still mounted.
echo "usb before: role=$(cat /sys/devices/sunxi_usb/usb_role 2>&1) gadget=$(cat /sys/devices/virtual/android_usb/android0/enable 2>&1)"
disableUsbDevice
echo "usb after: role=$(cat /sys/devices/sunxi_usb/usb_role 2>&1) gadget=$(cat /sys/devices/virtual/android_usb/android0/enable 2>&1)"
sleep 1
echo "== jumping to the new kernel"
set +x
sync
exec >/dev/null 2>&1
cd /
umount -a -r
kexec -e
while :; do sleep 1; done
