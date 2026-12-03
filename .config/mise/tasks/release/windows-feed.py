#!/usr/bin/env python3
#MISE description="CI: sign a Windows installer, list it in the Windows update feed, or check its signature"
#MISE hide=true
#MISE raw_args=true
"""Sign a Windows installer and list it in Crest's Windows update feed, or
check an installer's signature. windows_update_feed.py in .config/mise/lib
describes the feed and the key."""

import argparse
import base64
import pathlib
import sys
import time
import xml.etree.ElementTree as ElementTree

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "lib"))
from windows_update_feed import (  # noqa: E402
    CHANNELS,
    RELEASE_PUBLIC_KEY,
    FeedError,
    SigningKey,
    add_item,
    empty_feed,
    feed_item,
    verify,
    write_feed,
)


def read_key(source: str) -> SigningKey:
    text = sys.stdin.read() if source == "-" else pathlib.Path(source).read_text(encoding="utf-8")
    return SigningKey.from_sparkle(text)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)

    sign = commands.add_parser("sign", help="Print an installer's signature")
    sign.add_argument("installer", type=pathlib.Path)
    sign.add_argument("--key-file", default="-", help="The private key's file, or - for standard input")

    publish = commands.add_parser("publish", help="Sign an installer and list it in a feed")
    publish.add_argument("installer", type=pathlib.Path)
    publish.add_argument("--key-file", default="-", help="The private key's file, or - for standard input")
    publish.add_argument("--public-key", default=RELEASE_PUBLIC_KEY,
                         help="The key builds verify with, base64 (default: the release key)")
    publish.add_argument("--feed", type=pathlib.Path, help="The feed as published, if there is one")
    publish.add_argument("--output", type=pathlib.Path, required=True)
    publish.add_argument("--version", required=True)
    publish.add_argument("--build", type=int, required=True)
    publish.add_argument("--channel", choices=CHANNELS, required=True)
    publish.add_argument("--url", required=True, help="Where the installer is downloaded from")
    publish.add_argument("--release-notes-url")
    publish.add_argument("--maximum-versions", type=int, default=0,
                         help="Items of the channel to keep, newest first (0 keeps every one)")

    check = commands.add_parser("verify", help="Check an installer's signature")
    check.add_argument("installer", type=pathlib.Path)
    check.add_argument("--public-key", required=True)
    check.add_argument("--signature", required=True)

    args = parser.parse_args()
    try:
        if args.command == "verify":
            valid = verify(base64.b64decode(args.public_key), base64.b64decode(args.signature), path=args.installer)
            print("valid" if valid else "invalid")
            return 0 if valid else 1
        key = read_key(args.key_file)
        signature = key.sign(path=args.installer)
        if args.command == "sign":
            print(base64.b64encode(signature).decode())
            return 0
        if base64.b64decode(args.public_key) != key.public_key:
            raise FeedError("The private key is not the one builds verify updates with")
        if not verify(key.public_key, signature, path=args.installer):
            raise FeedError("The installer's signature does not verify")
        feed = ElementTree.parse(args.feed).getroot() if args.feed and args.feed.is_file() else empty_feed()
        item = feed_item(args.version, args.build, args.channel, args.url, args.installer.stat().st_size,
                         base64.b64encode(signature).decode(), args.release_notes_url, time.time())
        add_item(feed, item, args.maximum_versions)
        write_feed(feed, args.output)
        return 0
    except (FeedError, OSError, ElementTree.ParseError) as error:
        print(f"release:windows-feed: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
