"""Copies weapon, spell, skill and effect icons, and their in-game descriptions, out of the installed game (and the More
Map Variations mod) into public/local/ for the Combo Finder's level 15 details.

  python scripts/extract-art.py

public/local/ is git-ignored on purpose: the pictures and texts are the game's. Without them the page still works, with
plain symbols. Only reads the game and mod files. Run after extract-combat.py (same requirements).
"""
import glob
import importlib.util
import json
import os
import re
import struct
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("extract_combat", os.path.join(HERE, "extract-combat.py"))
xc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(xc)
LOCAL = os.path.join(xc.ROOT, "public", "local")
ATLASES = (("01_common_h", r"SB_(ItemIcon|StatusIcon)_\d+$"), ("21_common_dlc01_h", r"SB_(ItemIcon|StatusIcon)_DLC01_\d+$"))


def textures(tpf):
    """{name: DDS bytes} of a TPF."""
    if tpf[:4] != b"TPF\0":
        sys.exit("not a TPF file")
    out = {}
    for i in range(struct.unpack_from("<i", tpf, 8)[0]):
        off, size, _, _, _, _, name = struct.unpack_from("<IIBBBBI", tpf, 0x10 + i * 0x14)
        out[xc.utf16z(tpf, name)] = tpf[off:off + size]
    return out


def layouts(bnd):
    """{atlas: [(icon name, x, y, width, height)]}"""
    out = {}
    for name, data in xc.bnd4(bnd).items():
        subs = []
        for tag in re.findall(r"<SubTexture([^>]*)>", data.decode("utf-8", "replace")):
            a = dict(re.findall(r'(\w+)="([^"]*)"', tag))
            subs.append((a["name"].rsplit(".", 1)[0], *(int(a[k]) for k in ("x", "y", "width", "height"))))
        out[name.rsplit(".", 1)[0]] = subs
    return out


def crop(dds, x, y, width, height):
    """BC7 blocks of a rectangle (atlas icons start on block edges)."""
    h, w = struct.unpack_from("<II", dds, 12)
    if dds[84:88] != b"DX10" or struct.unpack_from("<I", dds, 128)[0] not in (97, 98, 99):
        sys.exit("icon atlas is not BC7")
    if x % 4 or y % 4 or width % 4 or height % 4:
        return None
    row = w // 4 * 16
    return b"".join(dds[148 + (y // 4 + by) * row + x // 4 * 16:][:width // 4 * 16] for by in range(height // 4))


def main():
    archives = xc.Archives()
    mods = sorted(glob.glob(os.path.join(os.path.expanduser("~"), "Games", "MMV", "*", "mod")))[:1]

    def menu(source, name):
        if source is None:
            return archives.read(f"/menu/{name}")
        path = os.path.join(source, "menu", name)
        return open(path, "rb").read() if os.path.exists(path) else None

    wanted = {"ItemIcon": set(), "StatusIcon": set()}
    for path in glob.glob(os.path.join(xc.DATA, "combat-*.json")):
        d = json.load(open(path, encoding="utf-8"))
        for group in (d["weapons"], d["spells"], d["skills"].values()):
            wanted["ItemIcon"] |= {x["ic"] for x in group if x.get("ic")}
        wanted["StatusIcon"] |= set(d["effectIcons"].values())

    blocks, images, done = [], [], set()
    size = 0
    # The mod's icons win over the game's under the same number: it is the mod's items that use them
    for source in [*mods, None]:
        for archive, pattern in ATLASES:
            tpf, layout = menu(source, archive + ".tpf.dcx"), menu(source, archive + ".sblytbnd.dcx")
            if not tpf or not layout:
                continue
            tex, lay = textures(xc.undcx(tpf)), layouts(xc.undcx(layout))
            for atlas, subs in lay.items():
                if not re.match(pattern, atlas) or atlas not in tex:
                    continue
                for name, x, y, w, h in subs:
                    m = re.match(r"MENU_(ItemIcon|StatusIcon)_(\d+)$", name)
                    if not m or int(m.group(2)) not in wanted[m.group(1)] or name in done or w > 200:
                        continue
                    data = crop(tex[atlas], x, y, w, h)
                    if data is None:
                        continue
                    done.add(name)
                    images.append({"name": f"{'item' if m.group(1) == 'ItemIcon' else 'status'}-{int(m.group(2))}", "width": w, "height": h, "offset": size})
                    blocks.append(data)
                    size += len(data)
    with tempfile.TemporaryDirectory() as tmp:
        files = os.path.join(tmp, "blocks.bin"), os.path.join(tmp, "list.json")
        open(files[0], "wb").write(b"".join(blocks))
        json.dump(images, open(files[1], "w"))
        subprocess.run(["node", os.path.join(HERE, "bc7-to-png.mjs"), *files, os.path.join(LOCAL, "icons")], check=True)

    # Descriptions: the short effect text, per file set
    clean = lambda s: re.sub(r"[ \t]+", " ", re.sub(r"<[^>]*>", "", s)).strip()
    sets = [("vanilla", archives.read("/msg/engus/item_dlc01.msgbnd.dcx"))]
    sets += [("mmv", open(os.path.join(m, "msg", "engus", "item_dlc01.msgbnd.dcx"), "rb").read()) for m in mods]
    for name, raw in sets:
        fmgs = {k: xc.read_fmg(v) for k, v in xc.bnd4(xc.undcx(raw)).items() if re.match(r"(Weapon|Magic|Arts|AttachEffect)(Info|Caption)(_dlc01)?\.fmg$", k)}
        d = json.load(open(os.path.join(xc.DATA, f"combat-{name}.json"), encoding="utf-8"))

        def text(kind, i):
            for f in (f"{kind}Info", f"{kind}Caption"):
                for k in (f"{f}_dlc01.fmg", f"{f}.fmg"):
                    s = fmgs.get(k, {}).get(i)
                    if s and clean(s) and not s.startswith("[ERROR]"):
                        return clean(s)
            return None
        out = {
            "weapons": {w["id"]: t for w in d["weapons"] if (t := text("Weapon", w["id"]))},
            "spells": {s["id"]: t for s in d["spells"] if (t := text("Magic", s["id"]))},
            "skills": {k.split("/")[0]: t for k in d["skills"] if (t := text("Arts", int(k.split("/")[0])))},
            "effects": {i: t for i in d["effects"] if (t := text("AttachEffect", int(i)))},
        }
        with open(os.path.join(LOCAL, f"text-{name}.json"), "w", encoding="utf-8") as f:
            json.dump(out, f, ensure_ascii=False, separators=(",", ":"))
        print(name, {k: len(v) for k, v in out.items()})
    have = {i["name"] for i in images}
    print("icons missing:", sum(f"item-{i}" not in have for i in wanted["ItemIcon"]), "items,", sum(f"status-{i}" not in have for i in wanted["StatusIcon"]), "effects")


main()
