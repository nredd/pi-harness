"""Disposable GTK3 accessibility fixture for opt-in live WSLg verification.

Requires `PI_CU_WSLG_LIVE=1` and `DISPLAY=:0` (plus `DBUS_SESSION_BUS_ADDRESS`) before loading GTK,
and forces `GDK_BACKEND=x11` so the window runs through WSLg XWayland. Never runs in Xvfb tests.

References:
    https://docs.gtk.org/gtk3/
"""

from __future__ import annotations

import os
import signal
import sys
import time
from types import FrameType

LIVE_ENV = "PI_CU_WSLG_LIVE"
TITLE_ENV = "PI_CU_WSLG_TITLE"
DEFAULT_TITLE = "PI CU WSLG FIXTURE"

try:
    import ctypes
except (ImportError, OSError) as error:
    sys.stderr.write(f"NOT RUN: `ctypes` unavailable: '{error}'\n")
    raise SystemExit(77) from error


def bind_runtime(gtk: ctypes.CDLL, atk: ctypes.CDLL, gobject: ctypes.CDLL) -> None:
    """Declare GTK3 function signatures before passing native pointers across the boundary."""
    pointer = ctypes.c_void_p
    number = ctypes.c_int
    text = ctypes.c_char_p

    def bind(lib: ctypes.CDLL, name: str, result: object, args: list[object]) -> None:
        function = getattr(lib, name)
        function.restype = result
        function.argtypes = args

    bind(gtk, "gtk_init_check", number, [pointer, pointer])
    bind(gtk, "gtk_window_new", pointer, [number])
    bind(gtk, "gtk_window_set_title", None, [pointer, text])
    bind(gtk, "gtk_window_set_wmclass", None, [pointer, text, text])
    bind(gtk, "gtk_window_set_default_size", None, [pointer, number, number])
    bind(gtk, "gtk_box_new", pointer, [number, number])
    bind(gtk, "gtk_entry_new", pointer, [])
    bind(gtk, "gtk_entry_get_text", text, [pointer])
    bind(gtk, "gtk_label_new", pointer, [text])
    bind(gtk, "gtk_label_set_text", None, [pointer, text])
    bind(gtk, "gtk_button_new_with_label", pointer, [text])
    bind(gtk, "gtk_container_add", None, [pointer, pointer])
    bind(gtk, "gtk_box_pack_start", None, [pointer, pointer, number, number, ctypes.c_uint])
    bind(gtk, "gtk_widget_get_accessible", pointer, [pointer])
    bind(atk, "atk_object_set_name", None, [pointer, text])
    bind(gobject, "g_signal_connect_data", ctypes.c_ulong, [pointer, text, pointer, pointer, pointer, number])
    bind(gtk, "gtk_widget_show_all", None, [pointer])
    bind(gtk, "gtk_widget_destroy", None, [pointer])
    bind(gtk, "gtk_events_pending", number, [])
    bind(gtk, "gtk_main_iteration_do", number, [number])


def main() -> int:
    """Run the WSLg synthetic window until it closes or receives SIGTERM.

    Returns:
        int: Zero after clean exit, 1 when refused/misconfigured, or 77 when GTK is unavailable.
    """
    if os.environ.get(LIVE_ENV) != "1" or os.environ.get("DISPLAY") != ":0":
        sys.stderr.write(
            f"{LIVE_ENV}=1 and DISPLAY=':0' are required (got DISPLAY='{os.environ.get('DISPLAY', '')}'): "
            "refusing to launch on an unapproved display\n"
        )
        return 1
    if not os.environ.get("DBUS_SESSION_BUS_ADDRESS"):
        sys.stderr.write("DBUS_SESSION_BUS_ADDRESS is required for WSLg AT-SPI accessibility\n")
        return 1
    os.environ["GDK_BACKEND"] = "x11"
    os.environ.pop("WAYLAND_DISPLAY", None)
    try:
        gtk = ctypes.CDLL("libgtk-3.so.0")
        atk = ctypes.CDLL("libatk-1.0.so.0")
        gobject = ctypes.CDLL("libgobject-2.0.so.0")
    except OSError as error:
        sys.stderr.write(f"NOT RUN: GTK runtime unavailable: '{error}'\n")
        return 77

    bind_runtime(gtk, atk, gobject)
    if not gtk.gtk_init_check(None, None):
        sys.stderr.write("GTK could not connect to the WSLg display\n")
        return 1
    return run_window(gtk, atk, gobject)


def run_window(gtk: ctypes.CDLL, atk: ctypes.CDLL, gobject: ctypes.CDLL) -> int:
    """Keep both native callbacks alive until the window closes or the session stops."""
    pointer = ctypes.c_void_p
    callback_type = ctypes.CFUNCTYPE(None, pointer, pointer)
    title = (os.environ.get(TITLE_ENV) or DEFAULT_TITLE).encode("utf-8")
    window = gtk.gtk_window_new(0)
    gtk.gtk_window_set_title(window, title)
    gtk.gtk_window_set_wmclass(window, b"pi-cu-wslg-fixture", b"PiCuWslgFixture")
    gtk.gtk_window_set_default_size(window, 400, 240)
    box = gtk.gtk_box_new(1, 8)
    entry = gtk.gtk_entry_new()
    button = gtk.gtk_button_new_with_label(b"Apply")
    status = gtk.gtk_label_new(b"Ready")
    atk.atk_object_set_name(gtk.gtk_widget_get_accessible(entry), b"Synthetic entry")
    gtk.gtk_container_add(window, box)
    for widget in (entry, button, status):
        gtk.gtk_box_pack_start(box, widget, 0, 0, 0)
    running = True
    window_closed = False

    def stop(_signum: int, _frame: FrameType | None) -> None:
        """Request a clean shutdown from Python's signal handler."""
        nonlocal running
        running = False

    def applied(_widget: int, _data: int) -> None:
        """Publish the entry value in the independently readable status label."""
        gtk.gtk_label_set_text(status, b"Applied: " + (gtk.gtk_entry_get_text(entry) or b""))

    def closed(_widget: int, _data: int) -> None:
        """Stop the event loop when the fixture window closes."""
        nonlocal running, window_closed
        running = False
        window_closed = True

    apply_callback = callback_type(applied)
    close_callback = callback_type(closed)
    gobject.g_signal_connect_data(button, b"clicked", ctypes.cast(apply_callback, pointer), None, None, 0)
    gobject.g_signal_connect_data(window, b"destroy", ctypes.cast(close_callback, pointer), None, None, 0)
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    gtk.gtk_widget_show_all(window)
    sys.stdout.write("WINDOW_READY\n")
    sys.stdout.flush()
    while running:
        while running and gtk.gtk_events_pending():
            gtk.gtk_main_iteration_do(0)
        time.sleep(0.02)
    if not window_closed:
        gtk.gtk_widget_destroy(window)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
