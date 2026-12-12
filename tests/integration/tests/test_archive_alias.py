"""Reviewed identical-alias admission for strict tar path validation.

Every hostile case builds a real tarball; nothing here executes npm or a stock package.

References:
- https://github.com/nredd/pi-harness/issues/1722
"""

from __future__ import annotations

import base64
import hashlib
import io
import tarfile
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING, Literal

import pytest
from pi_release import runtime_lock
from pi_release.runtime_lock import RuntimeLockError, validate_archive
from pi_release.upstream_inputs import ArchiveAlias

if TYPE_CHECKING:
    from pathlib import Path

PLAIN = "package/dist/index.js"
DOTTED = "package/./dist/index.js"
CONTENT = b"export const value = 1;\n"


@dataclass(frozen=True)
class Entry:
    """One tar member header and optional regular-file data."""

    name: str
    data: bytes | None = CONTENT
    kind: bytes = tarfile.REGTYPE
    linkname: str = ""
    pax: tuple[tuple[str, str], ...] = ()


def write(path: Path, entries: list[Entry]) -> Path:
    """Write a tarball with exact headers; gzip when the name ends in `.tgz`.

    Parameters:
        path (Path): destination.
        entries (list[Entry]): members in archive order.

    Returns:
        Path: the written archive.
    """
    mode: Literal["w:gz", "w"] = "w:gz" if path.suffix == ".tgz" else "w"
    with tarfile.open(path, mode, format=tarfile.PAX_FORMAT) as tar:
        for entry in entries:
            info = tarfile.TarInfo(entry.name)
            info.type = entry.kind
            info.mode, info.mtime = 0o644, 499162500
            info.linkname = entry.linkname
            info.pax_headers = dict(entry.pax)
            if entry.data is not None and entry.kind == tarfile.REGTYPE:
                info.size = len(entry.data)
            tar.addfile(info, io.BytesIO(entry.data or b"") if info.size else None)
    return path


def alias_record(data: bytes = CONTENT) -> ArchiveAlias:
    """Build the reviewed record for the default alias pair.

    Parameters:
        data (bytes): reviewed member bytes.

    Returns:
        ArchiveAlias: record for `DOTTED` and `PLAIN`.
    """
    return ArchiveAlias(
        integrity="sha512-" + base64.b64encode(hashlib.sha512(b"archive").digest()).decode(),
        names=(DOTTED, PLAIN),
        sha512=hashlib.sha512(data).hexdigest(),
    )


PAIR = [Entry("package/package.json", b"{}"), Entry(DOTTED), Entry(PLAIN)]


@pytest.mark.parametrize("suffix", [".tar", ".tgz"])
@pytest.mark.parametrize("reverse", [False, True])
def test_reviewed_identical_alias_is_admitted_only_with_its_record(
    tmp_path: Path, suffix: str, reverse: bool
) -> None:
    """Accept the reviewed pair in either order and keep rejecting it without the record."""
    entries = [PAIR[0], *(reversed(PAIR[1:]) if reverse else PAIR[1:])]
    path = write(tmp_path / f"a{suffix}", entries)
    validate_archive(path, strict_paths=True, alias=alias_record())
    with pytest.raises(RuntimeLockError, match="ambiguous extraction paths"):
        validate_archive(path, strict_paths=True)
    validate_archive(path)  # shipping non-strict mode keeps its raw-name behavior


def test_reviewed_alias_counts_as_two_physical_members(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Reject an alias pair that takes the physical member count over the limit."""
    path = write(tmp_path / "a.tar", PAIR)
    monkeypatch.setattr(runtime_lock, "MAX_ARCHIVE_MEMBERS", 2)
    with pytest.raises(RuntimeLockError, match="exceeds extraction limits"):
        validate_archive(path, strict_paths=True, alias=alias_record())


@pytest.mark.parametrize("limit", [len(CONTENT) - 1, len(CONTENT) + 2])
def test_alias_expansion_budget_is_checked_before_hashing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, limit: int
) -> None:
    """Do not hash an alias member when its own or cumulative size exceeds the budget."""
    path = write(tmp_path / "a.tar", PAIR)
    monkeypatch.setattr(runtime_lock, "MAX_ARCHIVE_SIZE", limit)
    hashed: list[int] = []
    original = runtime_lock.stream_digest
    monkeypatch.setattr(runtime_lock, "stream_digest", lambda stream: hashed.append(1) or original(stream))
    with pytest.raises(RuntimeLockError, match="exceeds extraction limits"):
        validate_archive(path, strict_paths=True, alias=alias_record())
    assert len(hashed) == (0 if limit < len(CONTENT) else 1)


def test_alias_member_without_extractable_content_is_rejected(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Reject a regular alias member if the tar reader returns no content stream."""
    path = write(tmp_path / "a.tar", PAIR)
    monkeypatch.setattr(tarfile.TarFile, "extractfile", lambda self, member: None)
    with pytest.raises(RuntimeLockError, match="not a plain regular file"):
        validate_archive(path, strict_paths=True, alias=alias_record())


def test_alias_requires_strict_mode(tmp_path: Path) -> None:
    """Refuse a record in the non-strict mode, where it could never be enforced."""
    path = write(tmp_path / "a.tar", PAIR)
    with pytest.raises(ValueError, match="requires `strict_paths`"):
        validate_archive(path, alias=alias_record())


@pytest.mark.parametrize("first", [False, True])
def test_alias_member_content_must_match_the_record(tmp_path: Path, first: bool) -> None:
    """Reject a copy whose bytes differ from the reviewed digest, in either position."""
    index = 1 if first else 2
    entries = list(PAIR)
    entries[index] = replace(entries[index], data=b"export const value = 2;\n")
    path = write(tmp_path / "a.tgz", entries)
    with pytest.raises(RuntimeLockError, match="differs from its record"):
        validate_archive(path, strict_paths=True, alias=alias_record())


def test_alias_hardlink_to_the_other_member_is_rejected(tmp_path: Path) -> None:
    """Reject a hardlink alias even though extraction would produce the reviewed bytes."""
    entries = [PAIR[0], PAIR[1], Entry(PLAIN, data=None, kind=tarfile.LNKTYPE, linkname=DOTTED)]
    path = write(tmp_path / "a.tar", entries)
    with pytest.raises(RuntimeLockError, match=r"not a plain regular file|unsupported member kind"):
        validate_archive(path, strict_paths=True, alias=alias_record())


@pytest.mark.parametrize("position", [1, 2])
@pytest.mark.parametrize(
    "kind",
    [tarfile.SYMTYPE, tarfile.LNKTYPE, tarfile.DIRTYPE, tarfile.FIFOTYPE, tarfile.CHRTYPE],
)
def test_alias_members_must_be_regular_files(tmp_path: Path, kind: bytes, position: int) -> None:
    """Reject links, directories and devices even when the other copy is reviewed bytes."""
    entries = list(PAIR)
    entries[position] = replace(entries[position], data=None, kind=kind, linkname="dist/other.js")
    path = write(tmp_path / "a.tar", entries)
    with pytest.raises(RuntimeLockError, match=r"not a plain regular file|unsupported member kind"):
        validate_archive(path, strict_paths=True, alias=alias_record())


@pytest.mark.parametrize("position", [1, 2])
@pytest.mark.parametrize("case", ["contiguous", "pax-mtime", "pax-comment", "pax-sparse", "linkname"])
def test_alias_members_need_ordinary_headers(tmp_path: Path, case: str, position: int) -> None:
    """Reject extension metadata and nonordinary types the record does not describe."""
    changes = {
        "contiguous": {"kind": tarfile.CONTTYPE},
        "pax-mtime": {"pax": (("mtime", "499162500.5"),)},
        "pax-comment": {"pax": (("comment", "x"),)},
        "pax-sparse": {"pax": (("GNU.sparse.major", "1"),)},
        "linkname": {"linkname": "dist/other.js"},
    }[case]
    entries = list(PAIR)
    entries[position] = replace(entries[position], **changes)
    path = write(tmp_path / "a.tar", entries)
    with pytest.raises(RuntimeLockError, match=r"not a plain regular file"):
        validate_archive(path, strict_paths=True, alias=alias_record())


@pytest.mark.parametrize(
    "case",
    ["raw-duplicate", "third-raw", "third-spelling", "second-pair", "unreviewed-spelling", "other-top"],
)
def test_only_the_reviewed_pair_may_alias(tmp_path: Path, case: str) -> None:
    """Reject any duplicate beyond the one reviewed pair, including raw-name repeats."""
    entries = list(PAIR)
    if case == "raw-duplicate":
        entries = [PAIR[0], Entry(PLAIN), Entry(PLAIN)]
    elif case == "third-raw":
        entries.append(Entry(PLAIN))
    elif case == "third-spelling":
        entries.append(Entry("package//dist/index.js"))
    elif case == "second-pair":
        entries += [Entry("package/lib/a.js"), Entry("package/./lib/a.js")]
    elif case == "unreviewed-spelling":
        entries = [PAIR[0], Entry("package/dist/./index.js"), Entry(PLAIN)]
    else:
        entries.append(Entry("other/dist/index.js"))
    path = write(tmp_path / "a.tar", entries)
    with pytest.raises(RuntimeLockError, match=r"ambiguous extraction paths|stale or unmatched"):
        validate_archive(path, strict_paths=True, alias=alias_record())


@pytest.mark.parametrize("case", ["no-alias", "one-name", "both-spellings-unrelated"])
def test_stale_or_unmatched_record_is_rejected(tmp_path: Path, case: str) -> None:
    """Reject a record the archive does not actually exhibit, so stale records cannot linger."""
    if case == "no-alias":
        entries = [PAIR[0], Entry(PLAIN)]
    elif case == "one-name":
        entries = [PAIR[0], Entry(DOTTED), Entry("package/dist/other.js")]
    else:
        entries = [PAIR[0], Entry(DOTTED, data=CONTENT), Entry("package/lib/index.js", data=CONTENT)]
    path = write(tmp_path / "a.tar", entries)
    with pytest.raises(RuntimeLockError, match="stale or unmatched"):
        validate_archive(path, strict_paths=True, alias=alias_record())


def test_unsafe_members_are_still_rejected_around_a_reviewed_alias(tmp_path: Path) -> None:
    """Keep traversal, link and size checks in force for the rest of an aliased archive."""
    for extra in (
        Entry("package/../x", data=b"x"),
        Entry("package/link", data=None, kind=tarfile.SYMTYPE, linkname="../x"),
    ):
        path = write(tmp_path / "a.tar", [*PAIR, extra])
        with pytest.raises(RuntimeLockError, match=r"unsafe member path|escaping symbolic link"):
            validate_archive(path, strict_paths=True, alias=alias_record())


@pytest.mark.parametrize(
    "names",
    [(PLAIN, PLAIN), (PLAIN, "package/other.js"), ("package/../x", PLAIN), ("", "package//")],
)
def test_alias_record_requires_two_raw_names_of_one_safe_path(names: tuple[str, str]) -> None:
    """Reject records that name equal, unrelated or unsafe members."""
    with pytest.raises(ValueError, match="two distinct raw names"):
        ArchiveAlias.model_validate({**alias_record().model_dump(), "names": names})


def test_validate_archive_hashes_only_reviewed_names(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Never hash unreviewed members, so a large archive stays on the streaming path."""
    path = write(tmp_path / "a.tgz", [*PAIR, Entry("package/big.bin", b"x" * 4096)])
    hashed: list[int] = []
    original = runtime_lock.stream_digest
    monkeypatch.setattr(runtime_lock, "stream_digest", lambda stream: hashed.append(1) or original(stream))
    validate_archive(path, strict_paths=True, alias=alias_record())
    assert hashed == [1, 1]
