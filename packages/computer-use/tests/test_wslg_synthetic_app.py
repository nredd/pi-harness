"""Exercise the disposable WSLg GTK fixture without connecting to a real display."""

import ctypes
import os
import runpy
import signal
import sys
from pathlib import Path
from unittest.mock import Mock

import pytest

FIXTURE = Path(__file__).parent / "fixtures/wslg-synthetic-app.py"
LIVE = "PI_CU_WSLG_LIVE"
BUS = "DBUS_SESSION_BUS_ADDRESS"


@pytest.fixture
def gtk(monkeypatch):
    monkeypatch.setattr(os, "environ", {"DISPLAY": ":0", LIVE: "1", BUS: "unix:path=/run/user/1000/bus"})
    library = Mock()
    monkeypatch.setattr(ctypes, "CDLL", Mock(return_value=library))
    return library


@pytest.mark.parametrize(
    "environment",
    [
        {"DISPLAY": ":0"},
        {"DISPLAY": ":99", LIVE: "1"},
        {"DISPLAY": ":0", LIVE: "0"},
        {LIVE: "1"},
    ],
)
def test_refuse_unapproved_display_before_loading_gtk(environment, monkeypatch, capsys):
    load = Mock(side_effect=AssertionError("GTK must stay unloaded"))
    monkeypatch.setattr(ctypes, "CDLL", load)
    monkeypatch.setattr(os, "environ", environment)
    with pytest.raises(SystemExit) as result:
        runpy.run_path(str(FIXTURE), run_name="__main__")
    assert result.value.code == 1
    assert "refusing to launch on an unapproved display" in capsys.readouterr().err
    load.assert_not_called()


def test_require_dbus_session_bus(monkeypatch, capsys):
    load = Mock(side_effect=AssertionError("GTK must stay unloaded"))
    monkeypatch.setattr(ctypes, "CDLL", load)
    monkeypatch.setattr(os, "environ", {"DISPLAY": ":0", LIVE: "1"})
    assert runpy.run_path(str(FIXTURE))["main"]() == 1
    assert "DBUS_SESSION_BUS_ADDRESS" in capsys.readouterr().err
    load.assert_not_called()


def test_missing_ctypes(monkeypatch, capsys):
    monkeypatch.setitem(sys.modules, "ctypes", None)
    with pytest.raises(SystemExit) as result:
        runpy.run_path(str(FIXTURE))
    assert result.value.code == 77
    assert "NOT RUN: `ctypes` unavailable" in capsys.readouterr().err


def test_missing_gtk(monkeypatch, capsys):
    monkeypatch.setattr(os, "environ", {"DISPLAY": ":0", LIVE: "1", BUS: "unix:path=/run/user/1000/bus"})
    monkeypatch.setattr(ctypes, "CDLL", Mock(side_effect=OSError("missing GTK")))
    assert runpy.run_path(str(FIXTURE))["main"]() == 77
    assert "NOT RUN: GTK runtime unavailable" in capsys.readouterr().err


def test_force_x11_before_attempting_connection(gtk, capsys):
    os.environ.update(GDK_BACKEND="wayland", WAYLAND_DISPLAY="wayland-0")

    def connect(*_args):
        assert os.environ["GDK_BACKEND"] == "x11"
        assert os.environ["DISPLAY"] == ":0"
        assert "WAYLAND_DISPLAY" not in os.environ
        return 0

    gtk.gtk_init_check.side_effect = connect
    assert runpy.run_path(str(FIXTURE))["main"]() == 1
    assert "GTK could not connect" in capsys.readouterr().err


@pytest.mark.parametrize("window_closed", [True, False])
def test_apply_and_clean_shutdown(gtk, monkeypatch, window_closed, capsys):
    handlers = {}
    monkeypatch.setattr(signal, "signal", handlers.__setitem__)
    gtk.gtk_entry_get_text.return_value = b"wslg text"
    gtk.gtk_events_pending.side_effect = [False, True]
    callback = ctypes.CFUNCTYPE(None, ctypes.c_void_p, ctypes.c_void_p)

    def dispatch(_blocking):
        callbacks = {
            c.args[1]: ctypes.cast(c.args[2], callback) for c in gtk.g_signal_connect_data.call_args_list
        }
        callbacks[b"clicked"](None, None)
        if window_closed:
            callbacks[b"destroy"](None, None)
        else:
            handlers[signal.SIGTERM](signal.SIGTERM, None)

    gtk.gtk_main_iteration_do.side_effect = dispatch
    assert runpy.run_path(str(FIXTURE))["main"]() == 0
    assert "WINDOW_READY" in capsys.readouterr().out
    gtk.gtk_label_set_text.assert_called_once_with(gtk.gtk_label_new.return_value, b"Applied: wslg text")
    if window_closed:
        gtk.gtk_widget_destroy.assert_not_called()
    else:
        gtk.gtk_widget_destroy.assert_called_once_with(gtk.gtk_window_new.return_value)
