"""Disposable GTK3 accessibility fixture, using only the installed GTK runtime.

The launcher must pass the private display it owns in `PI_CU_FIXTURE_OWNED_DISPLAY` (for example `:90`, never
`:0`) and set `DISPLAY` to the same value; anything else, including an inherited display, exits 1 before GTK
is initialized.

References:
    https://docs.gtk.org/gtk3/
"""

from __future__ import annotations

import os
import re
import signal
import sys
import time
from collections.abc import Callable
from types import FrameType

OWNED_DISPLAY_ENV = "PI_CU_FIXTURE_OWNED_DISPLAY"
OWNED_DISPLAY_PATTERN = re.compile(r":[1-9][0-9]*")

try:
    import ctypes
except (ImportError, OSError) as error:
    sys.stderr.write(f"NOT RUN: `ctypes` unavailable: '{error}'\n")
    raise SystemExit(77) from error


def main() -> int:
    """Run the synthetic window until it is closed or receives SIGTERM.

    Returns:
        int: Zero after clean exit, or 77 when GTK is unavailable.
    """
    # Refuse any display the launcher did not declare as its owned private display, before GTK is touched.
    owned = os.environ.get(OWNED_DISPLAY_ENV, "")
    if not OWNED_DISPLAY_PATTERN.fullmatch(owned) or os.environ.get("DISPLAY") != owned:
        sys.stderr.write(
            f"{OWNED_DISPLAY_ENV}='{owned}' must be a private display equal to `DISPLAY`"
            f" ('{os.environ.get('DISPLAY', '')}'): refusing a display that is not the owned display\n"
        )
        return 1
    # GTK must only ever reach the X11 display it was handed, never a Wayland socket (WSLg).
    os.environ["GDK_BACKEND"] = "x11"
    os.environ.pop("WAYLAND_DISPLAY", None)
    try:
        gtk = ctypes.CDLL("libgtk-3.so.0")
        atk = ctypes.CDLL("libatk-1.0.so.0")
        gobject = ctypes.CDLL("libgobject-2.0.so.0")
    except OSError as error:
        sys.stderr.write(f"NOT RUN: GTK runtime unavailable: '{error}'\n")
        return 77

    pointer = ctypes.c_void_p
    number = ctypes.c_int
    text = ctypes.c_char_p
    callback_type = ctypes.CFUNCTYPE(None, pointer, pointer)

    def bind(
        lib: ctypes.CDLL, name: str, result: object, args: list[object]
    ) -> Callable:
        """Bind one GTK function with explicit pointer-safe argument and result types.

        Parameters:
            lib (ctypes.CDLL): Loaded library that exports the function.
            name (str): Exported function name.
            result (object): ctypes result type, or `None` for void.
            args (list[object]): ctypes argument types.

        Returns:
            Callable: The typed foreign function.
        """
        function = getattr(lib, name)
        function.restype = result
        function.argtypes = args
        return function

    init = bind(gtk, "gtk_init_check", number, [pointer, pointer])
    if not init(None, None):
        sys.stderr.write("GTK could not connect to the supplied display\n")
        return 1
    window_new = bind(gtk, "gtk_window_new", pointer, [number])
    set_title = bind(gtk, "gtk_window_set_title", None, [pointer, text])
    set_class = bind(gtk, "gtk_window_set_wmclass", None, [pointer, text, text])
    set_size = bind(gtk, "gtk_window_set_default_size", None, [pointer, number, number])
    box_new = bind(gtk, "gtk_box_new", pointer, [number, number])
    entry_new = bind(gtk, "gtk_entry_new", pointer, [])
    entry_text = bind(gtk, "gtk_entry_get_text", text, [pointer])
    label_new = bind(gtk, "gtk_label_new", pointer, [text])
    label_set = bind(gtk, "gtk_label_set_text", None, [pointer, text])
    button_new = bind(gtk, "gtk_button_new_with_label", pointer, [text])
    add = bind(gtk, "gtk_container_add", None, [pointer, pointer])
    pack = bind(
        gtk,
        "gtk_box_pack_start",
        None,
        [pointer, pointer, number, number, ctypes.c_uint],
    )
    accessible = bind(gtk, "gtk_widget_get_accessible", pointer, [pointer])
    set_name = bind(atk, "atk_object_set_name", None, [pointer, text])
    connect = bind(
        gobject,
        "g_signal_connect_data",
        ctypes.c_ulong,
        [pointer, text, pointer, pointer, pointer, number],
    )
    show = bind(gtk, "gtk_widget_show_all", None, [pointer])
    destroy = bind(gtk, "gtk_widget_destroy", None, [pointer])
    pending = bind(gtk, "gtk_events_pending", number, [])
    iterate = bind(gtk, "gtk_main_iteration_do", number, [number])

    window = window_new(0)
    set_title(window, b"PI CU SYNTHETIC FIXTURE")
    set_class(window, b"pi-cu-synthetic", b"PiCuSynthetic")
    set_size(window, 400, 240)
    box = box_new(1, 8)
    entry = entry_new()
    button = button_new(b"Apply")
    status = label_new(b"Ready")
    set_name(accessible(entry), b"Synthetic entry")
    add(window, box)
    for widget in (entry, button, status):
        pack(box, widget, 0, 0, 0)
    running = True
    window_closed = False

    def stop(_signum: int, _frame: FrameType | None) -> None:
        """Request a clean shutdown from Python's signal handler.

        Parameters:
            _signum (int): Received signal number.
            _frame (FrameType | None): Interrupted frame.

        Returns:
            None: The event loop observes `running`.
        """
        nonlocal running
        running = False

    def applied(_widget: int, _data: int) -> None:
        """Publish the entry value in the independently readable status label.

        Parameters:
            _widget (int): Clicked button pointer.
            _data (int): Unused user data pointer.

        Returns:
            None: The status label text changes.
        """
        label_set(status, b"Applied: " + (entry_text(entry) or b""))

    def closed(_widget: int, _data: int) -> None:
        """Stop the event loop when the fixture window closes.

        Parameters:
            _widget (int): Destroyed window pointer.
            _data (int): Unused user data pointer.

        Returns:
            None: The event loop observes `running` and `window_closed`.
        """
        nonlocal running, window_closed
        running = False
        window_closed = True

    apply_callback = callback_type(applied)
    close_callback = callback_type(closed)
    connect(button, b"clicked", ctypes.cast(apply_callback, pointer), None, None, 0)
    connect(window, b"destroy", ctypes.cast(close_callback, pointer), None, None, 0)
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    show(window)
    while running:
        while running and pending():
            iterate(0)
        time.sleep(0.02)
    if not window_closed:
        destroy(window)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
