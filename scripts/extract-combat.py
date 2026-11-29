"""Builds public/data/combat-vanilla.json and combat-mmv.json: what weapons, weapon skills and spells do (attack
power, motion values, poise damage, guarding, attack timings) and what every relic effect really changes, read from
the installed game and from the More Map Variations mod. Used by the Combo Finder's level 15 view.

  python scripts/extract-combat.py

Only reads the game and mod files; only writes the two JSON files. Needs, in .extract/ (not committed):
  defs/*.xml        Nightreign paramdefs from github.com/soulsmods/Paramdex (NR/Defs)
  names/NpcParam.txt  Paramdex's NpcParam row names (NR/Names), for the bosses ailments are measured on
  Keys.cs, ArchiveKeys.cs   the published keys, from github.com/vawser/Smithbox
plus Node 22.15+ (zstd) and Windows (Oodle DLL from the game folder, AES from bcrypt.dll). Re-run after a game or MMV update.

How attacks are found: a weapon's motion category names its animation file (a25.tae ...); fixed animation ids are its
R1 chain, charged R2 and so on. An animation's events give the hit frames (type 1 = melee hit, 2 = projectile, 64 = spell),
playback speed changes (608) and when the next attack may start (action flags: 115 the next R1, 116 the next R2, 4 both,
29 the next cast). A tapped R2 is the start of the charge animation up to where it checks the button (special effect
100280, event 67), then its own release animation, as in the game's c0000.hks. Each hit names a behaviour "judge" id,
which BehaviorParam turns into an AtkParam row (motion values, poise) or a Bullet.
"""
import base64
import collections
import ctypes
import glob
import json
import math
import os
import re
import struct
import subprocess
import sys
import xml.etree.ElementTree as ET

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
TOOLS = os.path.join(ROOT, ".extract")
DATA = os.path.join(ROOT, "public", "data")
GAME = r"C:\Program Files (x86)\Steam\steamapps\common\ELDEN RING NIGHTREIGN\Game"
FPS = 30.0


# --------------------------------------------------------------------------- containers
def decrypt_regulation(path):
    """AES-256-CBC, then a zstd DCX. Node does both, so Python needs no packages."""
    key = re.search(r'NR_REGULATION_KEY = ParseHexString\("([^"]*)"', open(os.path.join(TOOLS, "Keys.cs"), encoding="utf-8").read()).group(1)
    js = """const{createDecipheriv:c}=require("crypto"),{zstdDecompressSync:z}=require("zlib"),f=require("fs");
const[,p,k]=process.argv,r=f.readFileSync(p),d=c("aes-256-cbc",Buffer.from(k,"hex"),r.subarray(0,16));d.setAutoPadding(false);
const e=r.subarray(16),b=Buffer.concat([d.update(e.subarray(0,e.length-e.length%16)),d.final()]);
if(b.subarray(0,3)+""!=="DCX"||b.subarray(40,44)+""!=="ZSTD"){console.error("unexpected regulation.bin format");process.exit(1)}
const o=b.readUInt32BE(20);f.writeSync(1,z(b.subarray(o,o+b.readUInt32BE(32))))"""
    js = js.replace("f.writeSync(1,z(b.subarray(o,o+b.readUInt32BE(32))))",
                    "const out=z(b.subarray(o,o+b.readUInt32BE(32)));let i=0;while(i<out.length)i+=f.writeSync(1,out,i,Math.min(65536,out.length-i))")
    r = subprocess.run(["node", "-e", js, path, key.replace(" ", "")], capture_output=True)
    if r.returncode:
        sys.exit(f"{path}: {r.stderr.decode()}")
    return r.stdout


def utf16z(b, off):
    end = off
    while b[end:end + 2] != b"\0\0":
        end += 2
    return b[off:end].decode("utf-16-le")


def bnd4(b):
    if b[:4] != b"BND4":
        sys.exit("not a BND4 file")
    count = struct.unpack_from("<i", b, 0x0C)[0]
    header = struct.unpack_from("<q", b, 0x20)[0]
    out = {}
    for i in range(count):
        o = 0x40 + i * header
        size = struct.unpack_from("<q", b, o + 8)[0]
        data, _, name = struct.unpack_from("<IiI", b, o + header - 12)
        out[utf16z(b, name).replace("\\", "/").rsplit("/", 1)[-1]] = b[data:data + size]
    return out


_oodle = None


def undcx(raw):
    global _oodle
    if raw[:4] != b"DCX\0":
        return raw
    if raw[0x28:0x2C] != b"KRAK":
        sys.exit(f"unexpected DCX compression {raw[0x28:0x2C]}")
    if _oodle is None:
        _oodle = ctypes.WinDLL(os.path.join(GAME, "oo2core_9_win64.dll")).OodleLZ_Decompress
        _oodle.restype = ctypes.c_ssize_t
        _oodle.argtypes = [ctypes.c_void_p, ctypes.c_ssize_t, ctypes.c_void_p, ctypes.c_ssize_t] + [ctypes.c_int] * 3 + \
            [ctypes.c_void_p, ctypes.c_ssize_t, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_ssize_t, ctypes.c_int]
    usize, csize = struct.unpack(">II", raw[0x1C:0x24])
    off = struct.unpack(">I", raw[0x14:0x18])[0]
    buf = ctypes.create_string_buffer(usize)
    if _oodle(raw[off:off + csize], csize, buf, usize, 1, 0, 0, None, 0, None, None, None, 0, 3) != usize:
        sys.exit("Oodle decompression failed")
    return buf.raw


def aes_ecb_decrypt(key, data):
    bc = ctypes.WinDLL("bcrypt.dll")
    alg, k, n = ctypes.c_void_p(), ctypes.c_void_p(), ctypes.c_ulong()
    mode = ctypes.create_unicode_buffer("ChainingModeECB")
    out = ctypes.create_string_buffer(len(data))
    ok = bc.BCryptOpenAlgorithmProvider(ctypes.byref(alg), ctypes.c_wchar_p("AES"), None, 0) == 0 \
        and bc.BCryptSetProperty(alg, ctypes.c_wchar_p("ChainingMode"), mode, ctypes.sizeof(mode), 0) == 0 \
        and bc.BCryptGenerateSymmetricKey(alg, ctypes.byref(k), None, 0, key, len(key), 0) == 0 \
        and bc.BCryptDecrypt(k, data, len(data), None, None, 0, out, len(data), ctypes.byref(n), 0) == 0
    if not ok:
        sys.exit("AES decryption failed")
    return out.raw


class Archives:
    """The game's data*.bhd/.bdt archives: files by path."""

    def __init__(self):
        src = open(os.path.join(TOOLS, "ArchiveKeys.cs"), encoding="utf-8").read()
        src = src[src.index("NightreignKeys ="):]
        self.files = {}
        for name, pem in re.findall(r'\["(\w+)"\]\s*=\s*@?"-----BEGIN RSA PUBLIC KEY-----(.*?)-----END', src, re.S):
            path = os.path.join(GAME, name + ".bhd")
            if not os.path.exists(path):
                continue
            n, e = self.public_key(base64.b64decode(re.sub(r"\s", "", pem)))
            raw, k = open(path, "rb").read(), (n.bit_length() + 7) // 8
            b = b"".join(pow(int.from_bytes(raw[i:i + k], "big"), e, n).to_bytes(k - 1, "big") for i in range(0, len(raw), k))
            if b[:4] != b"BHD5":
                sys.exit(f"{name}.bhd: wrong key (game update?)")
            buckets, off = struct.unpack_from("<ii", b, 0x10)
            for i in range(buckets):
                count, o = struct.unpack_from("<ii", b, off + i * 8)
                for j in range(count):
                    h, padded, size, at, _, aes = struct.unpack_from("<Qiiqqq", b, o + j * 0x28)
                    self.files[h] = (name, padded, size, at, aes, b)

    @staticmethod
    def public_key(b):
        def integer(i):
            n, i = b[i + 1], i + 2
            if n & 0x80:
                n, i = int.from_bytes(b[i:i + (n & 0x7F)], "big"), i + (n & 0x7F)
            return int.from_bytes(b[i:i + n], "big"), i + n
        start = 2 + (b[1] & 0x7F if b[1] & 0x80 else 0)
        n, i = integer(start)
        return n, integer(i)[0]

    def read(self, path):
        h = 0
        for c in path.lower():
            h = (h * 0x85 + ord(c)) & 0xFFFFFFFFFFFFFFFF
        name, padded, size, at, aes, b = self.files[h]
        with open(os.path.join(GAME, name + ".bdt"), "rb") as f:
            f.seek(at)
            raw = bytearray(f.read(padded))
        if aes:
            for i in range(struct.unpack_from("<i", b, aes + 16)[0]):
                s, e = struct.unpack_from("<qq", b, aes + 20 + i * 16)
                if 0 <= s < e:
                    raw[s:e] = aes_ecb_decrypt(b[aes:aes + 16], bytes(raw[s:e]))
        return bytes(raw[:size] if size else raw)


def read_fmg(b):
    groups = struct.unpack_from("<i", b, 0x0C)[0]
    strings = struct.unpack_from("<q", b, 0x18)[0]
    out = {}
    for g in range(groups):
        index, first, last, _ = struct.unpack_from("<iiii", b, 0x28 + g * 16)
        for k in range(last - first + 1):
            off = struct.unpack_from("<q", b, strings + (index + k) * 8)[0]
            if off:
                out[first + k] = utf16z(b, off)
    return out


# --------------------------------------------------------------------------- params
SIZES = {"s8": 1, "u8": 1, "s16": 2, "u16": 2, "s32": 4, "u32": 4, "f32": 4, "b32": 4, "angle32": 4, "f64": 8, "dummy8": 1, "fixstr": 1, "fixstrW": 2}
FORMATS = {"s8": "b", "u8": "B", "s16": "h", "u16": "H", "s32": "i", "u32": "I", "f32": "f", "b32": "i", "angle32": "f", "f64": "d"}


class Param:
    def __init__(self, data, definition):
        self.d = data
        version = struct.unpack_from("<h", data, 8)[0]
        count = struct.unpack_from("<H", data, 0x0A)[0]
        wide = bool(data[0x2D] & 4)
        self.rows = {}
        for i in range(count):
            row, _, off = struct.unpack_from("<iiq", data, 0x40 + i * 0x18) if wide else (*struct.unpack_from("<iI", data, 0x30 + i * 0x0C), 0)
            if not wide:
                off = _
            self.rows.setdefault(row, off)
        self.fields, off = {}, 0
        bits_size, bits_used, bits_at = 0, 0, 0
        for f in ET.parse(os.path.join(TOOLS, "defs", definition + ".xml")).getroot().find("Fields"):
            if (f.get("FirstVersion") and version < int(f.get("FirstVersion"))) or (f.get("RemovedVersion") and version >= int(f.get("RemovedVersion"))):
                continue
            t, name, n, bits = re.match(r"(\w+)\s+(\w+)\s*(?:\[(\d+)\])?\s*(?::\s*(\d+))?$", f.get("Def").split("=")[0].strip()).groups()
            size = SIZES[t]
            if bits:
                if bits_size != size or bits_used + int(bits) > size * 8:
                    bits_size, bits_used, bits_at = size, 0, off
                    off += size
                self.fields[name] = (t, bits_at, bits_used, int(bits), size)
                bits_used += int(bits)
            else:
                bits_size = 0
                self.fields[name] = (t, off, None, int(n or 1), size)
                off += size * int(n or 1)

    def __contains__(self, row):
        return row in self.rows

    def get(self, row, name):
        t, off, bit, n, size = self.fields[name]
        o = self.rows[row] + off
        if bit is not None:
            return (int.from_bytes(self.d[o:o + size], "little") >> bit) & ((1 << n) - 1)
        v = struct.unpack_from("<" + FORMATS[t], self.d, o)[0]
        return v


DEFINITION = {"AtkParam_Pc": "AtkParam", "BehaviorParam_PC": "BehaviorParam"}


# --------------------------------------------------------------------------- animation events
class TAE:
    def __init__(self, b):
        self.b = b
        n = struct.unpack_from("<i", b, 0x54)[0]
        table = struct.unpack_from("<q", b, 0x58)[0]
        self.anims = dict(struct.unpack_from("<qq", b, table + i * 16) for i in range(n))

    def events(self, anim):
        """[(type, start frame, end frame, parameter bytes)] and the animation this one borrows its events from (or None)."""
        b = self.b
        heads, _, _, info, count = struct.unpack_from("<qqqqi", b, self.anims[anim])
        kind = struct.unpack_from("<q", b, info)[0]
        out = []
        for i in range(count):
            s, e, d = struct.unpack_from("<qqq", b, heads + i * 24)
            t, _, p = struct.unpack_from("<iiq", b, d)
            out.append((t, struct.unpack_from("<f", b, s)[0] * FPS, struct.unpack_from("<f", b, e)[0] * FPS, b[p:p + 24]))
        return out, (struct.unpack_from("<i", b, info + 0x18)[0] if kind == 1 else None)


def seconds(events, frame):
    """Real time at `frame`, with playback speed changes (event 608: speed goes from a to b over its span)."""
    t, at = 0.0, 0.0
    for kind, s, e, p in sorted((x for x in events if x[0] == 608), key=lambda x: x[1]):
        a, b = struct.unpack_from("<ff", p)
        s, e = max(s, at), min(e, frame)
        if e <= s or not (0.05 < a < 20 and 0.05 < b < 20):
            continue
        t += (s - at) + (e - s) / ((a + b) / 2)
        at = e
    return (t + (frame - at)) / FPS


# --------------------------------------------------------------------------- extraction
ELEMENTS = ("Phys", "Mag", "Fire", "Thun", "Dark")
STATS = ("Strength", "Dexterity", "Magic", "Faith", "Luck")
STATUS = ("poizon", "disease", "blood", "freeze", "sleep", "madness")
NPC_STATUS = ("poison", "desease", "blood", "freeze", "sleep", "madness")  # NpcParam's resist_ spelling, same order
NPC_CORRECT = ("poison", "disease", "blood", "freeze", "sleep", "madness")  # and its resistCorrectId_ spelling
RECOVER = ("Poision", "Desease", "Blood", "Freeze", "Sleep", "Madness")  # PlayerCommonParam's spelling, same order
DOT = (0, 1)  # poison and scarlet rot: damage over time while they last
STATUS_GRAPH = {0: "correctType_Poison", 2: "correctType_Blood", 4: "correctType_Sleep", 5: "correctType_Madness"}  # Arcane-scaled buildup
GUARD = ("phys", "mag", "fire", "thun", "dark")
BOWS = {50, 51, 53, 55, 56}  # wepTypes that shoot ammunition
AMMO = {81, 83, 85, 86}
CATALYST = {57: "sorcery", 61: "incantation"}
MOVES = [  # id, label, animations (one-handed), chained
    ("r1", "R1 chain", [30000, 30010, 30020, 30030, 30040, 30050], True),
    ("r1b", "Two-handed R1 chain", [32000, 32010, 32020, 32030, 32040, 32050], True),
    ("r2", "Charged R2", [30500, 30510], True),
    ("r2b", "Two-handed charged R2", [32500, 32510], True),
    ("r2u", "R2", [30505, 30515], True),  # each after the first part of 30500 / 30510
    ("r2ub", "Two-handed R2", [32505, 32515], True),
    ("run", "Running R1", [30200], False),
    ("jump", "Jump R1", [31030], False),
    ("jump2", "Jump R2", [31230], False),
    ("jumpb", "Two-handed jump R2", [33230], False),
    ("gc", "Guard counter", [30700], False),
    ("gcb", "Two-handed guard counter", [32700], False),
]
# The first swing of an R1 chain on its own: what restarting the chain every time gives, the only hit "Improved Initial
# Standard Attack" boosts. An R1 pressed in the swing's combo window (115) continues the chain; one pressed once any action
# is allowed again (4, after that window) starts it over, so that is where a repeated first swing can follow.
FIRST = {"r1": ("r1f", "First R1 (repeated)"), "r1b": ("r1bf", "Two-handed first R1 (repeated)")}
# Critical hits: the weapon's riposte (on a staggered or stance-broken enemy) and backstab animations. Their damage comes from
# event 304, whose second number is the behaviour judge; the weapon's criticalMultiplier then scales it.
CRITS = [("crit", "Critical hit", 31700), ("backstab", "Backstab", 31710)]
HEROES = ["Wylder", "Guardian", "Ironeye", "Duchess", "Raider", "Revenant", "Recluse", "Executor", "Scholar", "Undertaker"]


def heft(h):
    """Rough size of a hit, for picking the biggest: motion values (x100) plus flat damage."""
    m = h.get("m", 0)
    return ((m if isinstance(m, (int, float)) else max(m)) * 100 + sum(h.get("f", ()))) * h.get("n", 1)


def same_hit(a, b):
    return a.get("m") == b.get("m") and a.get("f") == b.get("f")


def num(v):
    r = round(float(v), 4)
    return int(r) if r == int(r) else r


class Extract:
    def __init__(self, regulation, anibnd, msgbnd, label):
        self.label = label
        self.reg = {k.rsplit(".", 1)[0]: v for k, v in bnd4(decrypt_regulation(regulation)).items()}
        self.tae = {int(k[1:-4]): TAE(v) for k, v in bnd4(undcx(anibnd)).items() if re.match(r"a\d+\.tae$", k)}
        self.msg = {k: read_fmg(v) for k, v in bnd4(undcx(msgbnd)).items() if k.split(".")[0].split("_")[0] in ("WeaponName", "MagicName", "ArtsName")}
        self.params = {}
        self.skipped = collections.Counter()

    def p(self, name):
        if name not in self.params:
            self.params[name] = Param(self.reg[name], DEFINITION.get(name, name))
        return self.params[name]

    def names(self, kind):
        d = dict(self.msg[kind + ".fmg"])
        d.update({k: v for k, v in self.msg.get(kind + "_dlc01.fmg", {}).items() if v})
        return {k: re.sub(r"\s+", " ", v).strip() for k, v in d.items() if v and v.strip() and not v.startswith("[ERROR]")}

    # --- animations
    def anim(self, cats, anim):
        for c in cats:
            t = self.tae.get(c)
            if not t or anim not in t.anims:
                continue
            events, ref = t.events(anim)
            for _ in range(4):
                if ref is None or ref < 0:
                    break
                other = self.tae.get(ref // 1000000)
                if not other or ref % 1000000 not in other.anims:
                    break
                events, ref = other.events(ref % 1000000)
            return events
        return None

    @staticmethod
    def cancel(events, after, flags=(4,)):
        """First frame at or after `after` where the next action may start."""
        best = None
        for t, s, e, p in events:
            if t == 0 and struct.unpack_from("<i", p)[0] in flags and e > after:
                f = max(s, after)
                best = f if best is None else min(best, f)
        return best

    # --- attacks
    def attack(self, row):
        """AtkParam row -> compact hit: mv (motion value per element), flat (attack power per element), poise, sub."""
        A = self.p("AtkParam_Pc")
        if row not in A:
            return None
        mv = [A.get(row, f"atk{e}Correction") / 100 for e in ELEMENTS]
        flat = [A.get(row, f"atk{e}") for e in ELEMENTS]
        hit = {}
        if any(mv) and (not any(flat) or A.get(row, "isAddBaseAtk")):
            hit["m"] = num(mv[0]) if len(set(mv)) == 1 else [num(x) for x in mv]
        if any(flat):
            hit["f"] = flat
        if not hit:
            return None
        sa, sc = A.get(row, "atkSuperArmor"), A.get(row, "atkSuperArmorCorrection")
        if sa:
            hit["pf"] = num(sa)
        if sc:
            hit["pm"] = num(sc / 100)
        sub = [x for x in (A.get(row, "subCategory1"), A.get(row, "subCategory2")) if x]
        if sub:
            hit["s"] = sub
        status = A.get(row, "statusAilmentAtkPowerCorrectRate") / 100
        if status != 1:
            hit["st"] = num(status)
        aec = A.get(row, "overwriteAttackElementCorrectId")
        if aec > 0:
            hit["a"] = aec
        if "m" in hit and not any(flat) and A.get(row, "isAddBaseAtk") and isinstance(hit["m"], list):
            hit["ab"] = 1  # the whole attack power, dealt as these elements (Nightfarer moves: Wylder's fire spread)
        return hit

    def sparks(self, row):
        B = self.p("Bullet")
        ring = B.get(row, "HitBulletID") if row in B else -1
        return ring in B and B.get(ring, "numShoot") >= 8 and B.get(ring, "isUseSharedHitList") and B.get(ring, "homingAngle") <= 0

    def bullet(self, row, depth=0, parent=None, mv=False):
        """The hits one projectile lands on one target: its own, and those of what it turns into. A stage with the same
        damage as the one before it is the same projectile flying on, and projectiles that scatter away from each other
        (no homing, wide spread) land once. Projectiles that share a hit list are marked with how long (seconds) a target
        stays on it; see once(). Lingering clouds count one hit, so damage is not overstated."""
        B = self.p("Bullet")
        if row not in B or depth > 5:
            return []
        out = []
        hit = self.attack(B.get(row, "atkId_Bullet"))
        if hit and not hit.get("f") and not (mv and hit.get("m")):
            hit = None
        n = max(1, min(B.get(row, "numShoot"), 16))
        shared = B.get(row, "isUseSharedHitList") and B.get(row, "dmgHitRecordLifeTime")
        if shared:
            n = 1
            hit = hit and dict(hit, shared=shared)
        if n > 1 and B.get(row, "homingAngle") <= 0 and abs(B.get(row, "shootAngleInterval")) * (n - 1) > 60:
            n = 1
        if hit and not (parent and same_hit(hit, parent)):
            out.append(hit)
        here = hit if hit else parent
        for child in (B.get(row, "HitBulletID"), B.get(row, "intervalCreateBulletId")):
            # Sparks that fly off in all directions from where it struck: not a sure second hit
            if child > 0 and child != row and not (child == B.get(row, "intervalCreateBulletId") and self.sparks(child)):
                for h in self.bullet(child, depth + 1, here, mv):
                    if all(not same_hit(h, o) for o in out):
                        out.append(h)
        return [dict(h, n=h.get("n", 1) * n) if h.get("n", 1) * n > 1 else h for h in out]

    @staticmethod
    def once(shots):
        """[(seconds, hits)] -> hits. Projectiles sharing a hit list can't hit the same target again until it drops off the list."""
        out, until = [], -1.0
        for t, hits in sorted(shots, key=lambda x: x[0]):
            free = sorted((h for h in hits if "shared" in h), key=lambda h: -heft(h))
            out += [h for h in hits if "shared" not in h]
            if free and t >= until:
                out.append({k: v for k, v in free[0].items() if k != "shared"})
                until = t + free[0]["shared"]
        return out

    def behavior(self, variation, judge, series):
        """Hits for a behaviour judge id. series 1 = weapon attacks, 3 = weapon skills."""
        B = self.p("BehaviorParam_PC")
        for v in dict.fromkeys((variation, variation // 100 * 100, 0)):
            row = series * 100000000 + v * 1000 + judge
            if row not in B:
                continue
            kind, ref = B.get(row, "refType"), B.get(row, "refId")
            if kind == 0:
                hit = self.attack(ref)
                return [hit] if hit else []
            if kind == 1:
                return self.bullet(ref, mv=series >= 6)
            return []
        return None

    def stamina(self, events, variation, skill=False):
        """Stamina an animation's attacks cost: each attack behaviour it starts (the same events swings() counts) costs its
        BehaviorParam stamina once, however many hitboxes it has."""
        B = self.p("BehaviorParam_PC")
        total, last = 0, {}
        for t, s, e, p in sorted(events, key=lambda x: x[1]):
            if t not in (1, 2):
                continue
            judge = struct.unpack_from("<i", p, 8)[0]
            if not 0 <= judge < 9000 or (t == 2 and not skill and judge < 3000):
                continue
            if judge in last and s < last[judge]:
                continue  # another hitbox of the same swing
            last[judge] = e
            series, j = (3, judge - 3000) if judge >= 3000 else (1, judge)
            for v in dict.fromkeys((variation, variation // 100 * 100, 0)):
                row = series * 100000000 + v * 1000 + j
                if row in B:
                    total += max(0, B.get(row, "stamina"))
                    break
        return total

    def swings(self, events, variation, skill=False, hero=False):
        """[(frame, hits)] for the melee hits and projectiles of an animation. Hitboxes that start together are one swing (strongest kept).
        hero: a Nightfarer's own move, whose judges 6000-8999 are behaviour series 6-8."""
        found = []
        for t, s, e, p in events:
            if t not in (1, 2):
                continue
            judge = struct.unpack_from("<i", p, 8)[0]
            if not 0 <= judge < 9000 or (hero and judge < 6000):
                continue  # 9000+: projectiles that only fly while a weapon buff is up
            series, j = (judge // 1000, judge % 1000) if hero else (3, judge - 3000) if judge >= 3000 else (1, judge)
            if t == 2 and not skill and judge < 3000:
                continue
            hits = self.behavior(variation, j, series)
            if not hits:
                continue
            found.append((s, e, t, judge, hits))
        found.sort(key=lambda x: x[0])
        out = []
        size = lambda hits: sum(heft(h) for h in hits)
        for s, e, t, judge, hits in found:
            if t == 1 and out and out[-1][2] == 1 and s < out[-1][1] + 0.01 and s - out[-1][0] < 4:
                if size(hits) > size(out[-1][3]):
                    out[-1] = (out[-1][0], max(e, out[-1][1]), t, hits)
                continue
            out.append((s, e, t, hits))
        if any("shared" in h for _, _, _, hits in out for h in hits):
            shots = [(s / FPS, [h for h in hits if "shared" in h]) for s, _, _, hits in out]
            lands, until = {}, -1.0
            for i, (t, hits) in enumerate(shots):
                if hits and t >= until:
                    best = max(hits, key=heft)
                    lands[i], until = {k: v for k, v in best.items() if k != "shared"}, t + best["shared"]
            out = [(s, e, t, [h for h in hits if "shared" not in h] + ([lands[i]] if i in lands else [])) for i, (s, e, t, hits) in enumerate(out)]
        return [(s, hits) for s, _, _, hits in out if hits]

    def arrow(self, events, ammo):
        """Shots of a bow animation, as swings."""
        B, P = self.p("BehaviorParam_PC"), self.p("Bullet")
        found = []
        for t, s, e, p in events:
            judge = struct.unpack_from("<i", p, 8)[0]
            if t != 2 or not 0 <= judge < 3000:
                continue
            for j in dict.fromkeys((judge, 0)):
                row = 100000000 + ammo * 1000 + j
                if row in B and B.get(row, "refType") == 1 and B.get(row, "refId") in P:
                    hit = self.attack(P.get(B.get(row, "refId"), "atkId_Bullet"))
                    if hit and hit.get("m"):
                        found.append((s, [{k: v for k, v in hit.items() if k != "f"}]))
                    break
        return found

    def moveset(self, motion, special, variation, ammo=None):
        cats = [c for c in (special, motion) if c]
        out = []
        for key, label, anims, chained in MOVES:
            hits, time, steps, first, cost = [], 0.0, 0, None, 0
            if ammo is not None and key not in ("r1", "r1b"):
                continue
            for a in anims:
                events = self.anim(cats, a)
                if not events:
                    break
                found = self.swings(events, variation) if ammo is None else self.arrow(events, ammo)
                if not found:
                    break
                last = max(s for s, _ in found)
                end = self.cancel(events, last, (4, 116) if key.startswith("r2") else (4, 115)) or self.cancel(events, last, (16, 26, 22))
                lead = 0.0
                if key.startswith("r2u"):
                    start = self.anim(cats, a - 5)
                    release = [s for t, s, e, p in start or () if t == 67 and struct.unpack_from("<i", p)[0] == 100280]
                    if not release:
                        break
                    lead = seconds(start, min(release))
                if end is None:
                    if key.startswith("jump"):
                        end = last + 20  # landing is a separate animation; about 20 frames until the next attack
                    else:
                        break
                hits += [h for _, hs in found for h in hs]
                time += lead + seconds(events, end)
                cost += self.stamina(events, variation) if ammo is None else 0
                steps += 1
                restart = steps == 1 and key in FIRST and ammo is None and self.cancel(events, last, (4,))
                if restart:
                    first = {"k": FIRST[key][0], "t": num(lead + seconds(events, restart)), "h": list(hits), **({"sc": cost} if cost else {})}
                if not chained:
                    break
            if steps:
                move = {"k": key, "t": num(time), "h": hits}
                if cost:
                    move["sc"] = cost
                if steps > 1:
                    move["n"] = steps
                out.append(move)
                if first and steps > 1:
                    out.append(first)
        if ammo is None:
            for key, label, a in CRITS:
                events = self.anim(cats, a)
                hits, last = [], None
                for t, s, e, p in events or ():
                    if t == 304 and (got := self.behavior(variation, struct.unpack_from("<i", p, 4)[0], 1)):
                        hits += got
                        last = s if last is None else max(last, s)
                if hits:
                    end = self.cancel(events, last, (4, 115, 116)) or self.cancel(events, last, (16, 26, 22))
                    out.append({"k": key, "t": num(seconds(events, end if end is not None else last + 30)), "h": hits})
        return out

    def skill(self, art, variation):
        S = self.p("SwordArtsParam")
        cat = 600 + S.get(art, "swordArtsType")
        best = None
        for a in (40000, 40050, 40005, 40010, 40060):
            events = self.anim([cat], a)
            if not events:
                continue
            found = self.swings(events, variation, skill=True)
            if not found:
                continue
            last = max(s for s, _ in found)
            end = self.cancel(events, last, (4,)) or self.cancel(events, last, (16, 26, 22, 32))
            if end is None:
                continue
            best = {"k": "skill", "t": num(seconds(events, end)), "h": [h for _, hs in found for h in hs]}
            if (cost := self.stamina(events, variation, skill=True)):
                best["sc"] = cost
            break
        if not best:
            return None
        fp = [S.get(art, f) for f in ("useMagicPoint_L2", "useMagicPoint_R1", "useMagicPoint_R2")]
        best["fp"] = next((x for x in fp if x > 0), 0)
        if fp[0] <= 0 and best["fp"]:
            best["stance"] = 1  # the FP is paid by the follow-up: a stance comes first, so the time is only part of it
        return best

    def cast(self, events, refs):
        """(hits, last frame) of a casting animation: event 64 fires the spell's numbered projectile or strike."""
        shots, last, fired = [], None, set()
        B = self.p("Bullet")
        for t, s, e, p in events or []:
            if t != 64 or p[8] > 9:
                continue
            kind, ref = refs[p[8]]
            if ref <= 0:
                continue
            if kind == 1:
                got = self.bullet(ref) if ref in B else []
            else:
                hit = self.attack(ref)
                got = [hit] if hit and hit.get("f") and (ref, round(s)) not in fired else []
            fired.add((ref, round(s)))
            if got:
                shots.append((s / FPS, got))
                last = s if last is None else max(last, s)
        return self.once(shots), last

    def spells(self):
        M, names = self.p("Magic"), self.names("MagicName")
        out = []
        for m in M.rows:
            kind = {3: "sorcery", 4: "incantation"}.get(M.get(m, "spEffectCategory"))
            if not kind or m not in names:
                continue
            refs = [(M.get(m, f"refCategory{i}"), M.get(m, f"refId{i}")) for i in range(1, 11)]
            sub = [x for x in (M.get(m, "subCategory1"), M.get(m, "subCategory2")) if x]
            cat = 400 + M.get(m, "refType")
            spell = {"id": m, "n": names[m], "ic": M.get(m, "iconId"), "k": kind, "fp": M.get(m, "mp"), "s": sub, "c": []}
            # A cast is a wind-up (45000) and then the cast itself. With a charged version, 45010 is the charged cast and
            # 45011 the tap. Casting the same spell again goes straight to 45020, 45030, 45020 ... (no wind-up) when it has
            # those. Channelled spells hold 45012 in a loop. The wind-up ends somewhere in a window, sooner with more Dexterity.
            loop = M.get(m, "consumeLoopMP_forMenu")
            found = {a: e for a in (45000, 45010, 45011, 45012, 45020, 45021, 45030, 45031) if (e := self.anim([cat], a))}
            windup = next(([num(e / FPS), num(s / FPS)] for t, s, e, p in found.get(45000, []) if t == 300 and struct.unpack_from("<H", p)[0] == 93), None)
            if loop > 0 and 45012 in found:
                held, _ = self.cast(found[45012], refs)
                length = max((e for t, s, e, p in found[45012] if e < 600), default=0)
                if held and length > 5:
                    spell["c"].append({"k": "held", "t": num(seconds(found[45012], length)), "h": held, "fp": loop, "sc": max(0, M.get(m, "stamina"))})
                plans = []
            elif 45011 in found and self.cast(found[45011], refs)[0]:
                plans = [("tap", (45011, 45021, 45031), 0), ("charged", (45010, 45020, 45030), M.get(m, "mp_charge"))]
            else:
                plans = [("tap", (45010, 45020, 45030), 0)]
            for name, chain, extra in plans:
                hits, time, quick, casts = None, 0.0, 0.0, 0
                for a in chain:
                    got, last = self.cast(found.get(a), refs)
                    if not got:
                        break
                    events = found[a]
                    end = self.cancel(events, last, (29, 4, 115)) or self.cancel(events, last, (16, 26, 22))
                    if end is None:
                        break
                    # Dexterity also lets the next cast start sooner, within this window
                    early = next((s for t, s, e, p in events if t == 300 and struct.unpack_from("<HH", p) == (29, 5) and last <= s <= end), end)
                    hits, time, quick, casts = hits or got, time + seconds(events, end), quick + seconds(events, early), casts + 1
                if casts:
                    c = {"k": name, "t": num(quick / casts), "h": hits, "fp": spell["fp"] + max(extra, 0),
                         "sc": max(0, M.get(m, "stamina")) + (max(0, M.get(m, "stamina_charge")) if name == "charged" else 0)}
                    slow, fast = windup or (0, 0)
                    c["w"] = [num((slow + time - quick) / casts), num(fast / casts)]
                    spell["c"].append(c)
            if spell["c"]:
                out.append(spell)
            else:
                self.skipped["spells without damage or timing"] += 1
        return out

    # --- weapons
    def weapons(self, start_arts=()):
        W, R, names, arts = self.p("EquipParamWeapon"), self.p("ReinforceParamWeapon"), self.names("WeaponName"), self.names("ArtsName")
        C = self.p("EquipParamCustomWeapon")
        obtainable = {C.get(r, "targetWeaponId") for r in C.rows}
        S = self.p("SpEffectParam")
        heroes = [h["n"] for h in self.heroes().values()]
        out, movesets, skills, seen = [], {}, {}, set()
        for w in W.rows:
            t = W.get(w, "wepType")
            if w not in names or w not in obtainable or t in AMMO or names[w] == "Unarmed":
                continue
            base = W.get(w, "reinforceTypeId")
            rows = [r for r in range(base, base + 10) if r in R and (r == base or r % 100 < 10)]
            if not rows:
                continue
            top = rows[-1]
            ar = [num(W.get(w, f"attackBase{b}") * R.get(top, f"{r}AtkRate")) for b, r in (("Physics", "physics"), ("Magic", "magic"), ("Fire", "fire"), ("Thunder", "thunder"), ("Dark", "dark"))]
            corr = [num(W.get(w, f"correct{s}") * R.get(top, f"correct{s}Rate")) for s in ("Strength", "Agility", "Magic", "Faith", "Luck")]
            weapon = {
                "id": w, "n": names[w], "t": t, "r": W.get(w, "rarity"), "ic": W.get(w, "iconId"), "ar": ar, "cr": corr,
                "ct": [W.get(w, f"correctType_{e}") for e in ("Physics", "Magic", "Fire", "Thunder", "Dark")],
                "ae": W.get(w, "attackElementCorrectId"), "p": num(W.get(w, "saWeaponDamage") * R.get(top, "saWeaponAtkRate")),
                "b": num(R.get(top, "baseAtkRate")),
            }
            if abs(W.get(w, "criticalMultiplier") - 1) > 1e-4:
                weapon["cm"] = num(W.get(w, "criticalMultiplier"))
            if abs(W.get(w, "staminaConsumptionRate") - 1) > 1e-4:
                weapon["sr"] = num(W.get(w, "staminaConsumptionRate"))
            if W.get(w, "enableGuard"):
                weapon["g"] = [num(W.get(w, f"{g}GuardCutRate") * R.get(top, f"{r}GuardCutRate")) for g, r in zip(GUARD, ("physics", "magic", "fire", "thunder", "dark"))]
                weapon["gb"] = num(W.get(w, "staminaGuardDef") * R.get(top, "staminaGuardDefRate"))
            if t in CATALYST:
                weapon["sp"] = num(R.get(top, "unknown_1"))
            status, dots, graphs = {}, {}, {}
            for i in range(3):
                sp = W.get(w, f"spEffectBehaviorId{i}")
                if sp > 0 and sp + 0 in S:
                    up = sp + (R.get(top, f"spEffectId{i + 1}") or 0)
                    use = up if up in S else sp
                    for k, f in enumerate(STATUS):
                        v = S.get(use, f + "AttackPower") or S.get(sp, f + "AttackPower")
                        if v:
                            status[k] = v
                            if k in DOT:
                                dots[k] = self.dot(use if S.get(use, f + "AttackPower") else sp)
                            if k in STATUS_GRAPH and S.get(use, "isUseStatusAilmentAtkPowerCorrect") and corr[4] > 0:
                                graphs[k] = W.get(w, STATUS_GRAPH[k])
            if status:
                weapon["st"] = status
            if dots:
                weapon["sd"] = dots
            if graphs:  # buildup grows with Arcane: its scaling (cr[4]) on this curve
                weapon["sg"] = graphs
            # Starting gear only its own Nightfarer has (reinforce types 100 and 4800, plus the two shields)
            owner = next((h for h in heroes if re.match(h + r"'s? ", names[w])), None)
            if owner and (base in (100, 4800) or w in (30750000, 32750000, 33770000)):
                weapon["h"] = owner
            same = (weapon["n"], *map(str, (ar, corr, t)))
            if same in seen:
                continue
            seen.add(same)
            key = f"{W.get(w, 'wepmotionCategory')}/{W.get(w, 'spAtkcategory')}/{W.get(w, 'behaviorVariationId')}"
            ammo = None
            if t in BOWS:
                arrow = {50: 50000000, 51: 50000000, 53: 51000000, 55: 52000000, 56: 53000000}[t]
                if arrow in W:
                    ammo = W.get(arrow, "behaviorVariationId")
                    weapon["aa"] = [W.get(arrow, f"attackBase{b}") for b in ("Physics", "Magic", "Fire", "Thunder", "Dark")]
                    key += f"/{ammo}"
            if t not in BOWS or ammo is not None:
                if key not in movesets:
                    movesets[key] = self.moveset(W.get(w, "wepmotionCategory"), W.get(w, "spAtkcategory"), W.get(w, "behaviorVariationId"), ammo)
                if movesets[key]:
                    weapon["mv"] = key
            art = W.get(w, "swordArtsParamId")
            if art in self.p("SwordArtsParam") and art in arts:
                sk = f"{art}/{W.get(w, 'behaviorVariationId')}"
                if sk not in skills:
                    s = self.skill(art, W.get(w, "behaviorVariationId"))
                    skills[sk] = dict(s, n=arts[art], art=art, ic=self.p("SwordArtsParam").get(art, "iconId")) if s else None
                if skills[sk]:
                    weapon["sk"] = sk
            if base == 100:  # relics can change a starting armament's skill
                for extra in start_arts:
                    sk = f"{extra}/{W.get(w, 'behaviorVariationId')}"
                    if sk not in skills:
                        s = self.skill(extra, W.get(w, "behaviorVariationId"))
                        skills[sk] = dict(s, n=arts.get(extra, "Skill"), art=extra, ic=self.p("SwordArtsParam").get(extra, "iconId")) if s else None
                weapon["va"] = W.get(w, "behaviorVariationId")
            out.append(weapon)
        return out, {k: v for k, v in movesets.items() if v}, {k: v for k, v in skills.items() if v}

    def dot(self, sp):
        """[% of max HP, flat HP, every N seconds, for N seconds] an ailment's special effect takes while it lasts."""
        S = self.p("SpEffectParam")
        return [num(S.get(sp, "changeHpRate")), S.get(sp, "changeHpPoint"), num(S.get(sp, "motionInterval")), num(S.get(sp, "effectEndurance"))]

    def enemies(self):
        """Bosses to measure ailments on: { row: {n, hp, r: resistance per ailment, g: growth table per ailment} }, plus the
        growth tables (resistance after the 1st..5th proc = base x rate + points) and how fast buildup wears off (per second).
        Names come from Paramdex's NpcParam row names (.extract/names/NpcParam.txt)."""
        path = os.path.join(TOOLS, "names", "NpcParam.txt")
        if not os.path.exists(path):
            return None
        names = {}
        for line in open(path, encoding="utf-8"):
            a, _, b = line.strip().partition(" ")
            if a.isdigit() and re.search(r"\((?:Enhanced )?Boss|Night Boss\)|Night Boss;", b) and "Spirit" not in b and "Entourage" not in b:
                names[int(a)] = b.replace(" - ", ", ")
        N, RC, PC = self.p("NpcParam"), self.p("ResistCorrectParam"), self.p("PlayerCommonParam")
        out, seen, tables = {}, set(), set()
        for r, n in sorted(names.items()):
            if r not in N:
                continue
            e = {"n": n, "hp": N.get(r, "hp"), "r": [N.get(r, f"resist_{s}") for s in NPC_STATUS], "g": [N.get(r, f"resistCorrectId_{s}") for s in NPC_CORRECT]}
            same = json.dumps([re.sub(r" \((?:Enhanced )?Boss\)$", "", n), e["r"], e["g"]])
            if same in seen:
                continue
            seen.add(same)
            out[r] = e
            tables |= set(e["g"])
        pc = list(PC.rows)[0]
        return {
            "list": out,
            "growth": {i: [[num(RC.get(i, f"addPoint{k}")) for k in range(1, 6)], [num(RC.get(i, f"addRate{k}")) for k in range(1, 6)]] for i in sorted(tables) if i in RC},
            "decay": [num(PC.get(pc, f"resistRecoverPoint_{s}_Enemy")) for s in RECOVER],
        }

    def hero_moves(self, menu):
        """Each Nightfarer's character skill and Ultimate Art: { index: { skill: {n, t, h, cd}, ult: {n, t, h} } }. They are the
        Nightfarer's own animations (category 900 + index; skills 5x0000, Ultimate Arts 6x0000), and their hits are motion values
        on the equipped weapon's attack power (subcategory 122: character skill, 123: Ultimate Art). The first animation of each
        that deals damage is taken. cd: the skill's cooldown in seconds (0: none, the skill is a stance or a resource).
        Restage (Duchess) deals no damage of its own: the game replays recent damage in code (combat.js)."""
        H = self.p("HeroParam")
        out = {}
        for i, name in enumerate(HEROES):
            cat, row = 900 + i, i + 1
            t = self.tae.get(cat)
            if not t or row not in H:
                continue
            entry = {}
            for key, lo, title in (("skill", 500000, "characterSkillTitleId"), ("ult", 600000, "ultimateArtTitleId")):
                n = menu.get(H.get(row, title), key)
                for a in sorted(x for x in t.anims if lo + i * 10000 <= x < lo + (i + 1) * 10000):
                    events = self.anim([cat], a)
                    found = self.swings(events or [], 0, skill=True, hero=True)
                    if not found:
                        continue
                    last = max(s for s, _ in found)
                    end = self.cancel(events, last, (4, 115, 116)) or self.cancel(events, last, (16, 26, 22, 32))
                    # The same projectile fired twice on one frame (Soulblood Song's pair): one hit
                    hits, seen = [], set()
                    for f, hs in found:
                        for h in hs:
                            if (key2 := (round(f), json.dumps(h, sort_keys=True))) not in seen:
                                seen.add(key2)
                                hits.append(h)
                    move = {"n": n, "a": a, "t": num(seconds(events, end if end is not None else last + 30)), "h": hits}
                    if (cost := self.stamina(events, 0, skill=True)):
                        move["sc"] = cost
                    entry[key] = move
                    break
                else:
                    entry[key] = {"n": n}  # no damage of its own
                if key == "skill":
                    entry[key]["cd"] = num(H.get(row, "characterAbilityCooldown"))
            out[i] = entry
        return out

    def skill_rates(self, ids, names):
        """{relic effect id: {ks: Restage's share of recent damage}} or {kr: the share a dagger chain's finisher replays}. The
        relic's own special effect only marks it; the rate is on the row after it, which the game's code applies."""
        A, S = self.p("AttachEffectParam"), self.p("SpEffectParam")
        out = {}
        for i in sorted(ids):
            p = A.get(i, "passiveSpEffectId_1") if i in A else -1
            if p > 0 and p + 1 in S and S.get(p + 1, "characterSkillAttackRate") > 0:
                rate = num(S.get(p + 1, "characterSkillAttackRate"))
                out[i] = {"kr": rate} if re.search(r"dagger chain", names.get(i, ""), re.I) else {"ks": rate}
        return out

    def heroes(self):
        H = self.p("HeroStatusParam")
        names = ["Wylder", "Guardian", "Ironeye", "Duchess", "Raider", "Revenant", "Recluse", "Executor", "Scholar", "Undertaker"]
        out = {}
        for i, n in enumerate(names):
            row = next((r for r in H.rows if r // 10000 == i + 1 and H.get(r, "totalLevel") == 15), None)
            out[i] = {"n": n, "s": [H.get(row, f"stat{x}") for x in ("Vigor", "Mind", "Endurance", "Strength", "Dexterity", "Intelligence", "Faith", "Arcane")]}
        return out

    def curves(self, ids):
        C = self.p("CalcCorrectGraph")
        return {i: [[num(C.get(i, f"stageMaxVal{k}")) for k in range(5)], [num(C.get(i, f"stageMaxGrowVal{k}")) for k in range(5)],
                    [num(C.get(i, f"adjPt_maxGrowVal{k}")) for k in range(5)]] for i in sorted(ids) if i in C}

    def element_scaling(self, ids):
        """Per attackElementCorrectId, 5 elements x 5 stats: share of the stat's scaling that counts (0-1), or [share, replacement scaling %]."""
        A = self.p("AttackElementCorrectParam")
        out = {}
        for i in sorted(ids):
            if i not in A:
                continue
            rows = []
            for e in ("Physics", "Magic", "Fire", "Thunder", "Dark"):
                row = []
                for s in STATS:
                    on = A.get(i, f"is{s}Correct_by{e}")
                    share = num(A.get(i, f"Influence{s}CorrectRate_by{e}") / 100) if on else 0
                    over = A.get(i, f"overwrite{s}CorrectRate_by{e}")
                    row.append([share, over] if on and over >= 0 else share)
                rows.append(row)
            out[i] = rows
        return out

    # --- relic effects
    RATES = ("physicsAttackRate", "magicAttackRate", "fireAttackRate", "thunderAttackRate", "darkAttackRate")
    POWER = ("physicsAttackPowerRate", "magicAttackPowerRate", "fireAttackPowerRate", "thunderAttackPowerRate", "darkAttackPowerRate")
    ADDS = ("physicsAttackPower", "magicAttackPower", "fireAttackPower", "thunderAttackPower", "darkAttackPower")
    STAT_ADDS = ("addLifeForceStatus", "addWillpowerStatus", "addEndureStatus", "addStrengthStatus", "addDexterityStatus", "addMagicStatus", "addFaithStatus", "addLuckStatus")

    def modifier(self, row):
        S = self.p("SpEffectParam")
        g = lambda f: S.get(row, f) if f in S.fields else 0
        m = {}
        rates = [g(a) * (g(b) if b in S.fields else 1) for a, b in zip(self.RATES, self.POWER)]
        if any(abs(r - 1) > 1e-4 for r in rates):
            m["r"] = num(rates[0]) if len({num(r) for r in rates}) == 1 else [num(r) for r in rates]
        if any(g(a) for a in self.ADDS):
            m["f"] = [num(g(a)) for a in self.ADDS]
        if any(g(a) for a in self.STAT_ADDS):
            m["st"] = [g(a) for a in self.STAT_ADDS]
        if abs(g("saAttackPowerRate") - 1) > 1e-4:
            m["p"] = num(g("saAttackPowerRate"))
        if abs(g("guardStaminaMult") - 1) > 1e-4:
            m["gs"] = num(g("guardStaminaMult"))
        # Ailments put on attacks ("Attacks inflict ...") name the ailment as the attack's attribute; curses that build one up
        # on yourself don't
        status = {k: g(f + "AttackPower") for k, f in enumerate(STATUS) if g(f + "AttackPower")}
        if status and 20 <= g("spAttribute") <= 26:
            m["sb"] = status
            dots = {k: self.dot(row) for k in status if k in DOT}
            if dots:
                m["sd"] = dots
        costs = [num(g(f)) for f in ("magicConsumptionRate", "miracleConsumptionRate", "artsConsumptionRate")]
        if any(abs(c - 1) > 1e-4 for c in costs):
            m["fp"] = costs
        vitals = [num(g(f)) for f in ("maxHpRate", "maxMpRate", "maxStaminaRate")]
        if any(abs(v - 1) > 1e-4 and v > 0 for v in vitals):
            m["v"] = vitals
        taken = [num(g(f)) for f in ("slashDamageCutRate", "magicDamageCutRate", "fireDamageCutRate", "thunderDamageCutRate", "darkDamageCutRate")]
        if any(abs(v - 1) > 1e-4 and v > 0 for v in taken):
            m["n"] = taken
        if g("staminaRecoverChangeSpeed"):
            m["rg"] = g("staminaRecoverChangeSpeed")  # stamina recovered per second, added
        if abs(g("consumeStaminaRate") - 1) > 1e-4 and g("consumeStaminaRate") > 0:
            m["cs"] = num(g("consumeStaminaRate"))
        if g("changeStaminaPoint") < 0:
            m["sh"] = -g("changeStaminaPoint")  # stamina given back (each time it triggers: on landing a hit)
            if g("effectEndurance") > 0:
                m["shd"] = num(g("effectEndurance"))  # it can't trigger again while it lasts
        for key, f in (("po", "toughnessDamageCutRate"), ("cd", "characterSkillCooldownReduction"), ("ul", "ultimateArtGauge")):
            if abs(g(f) - 1) > 1e-4 and g(f) > 0:
                m[key] = num(g(f))
        if g("dexterityCancelSystemOnlyAddDexterity"):
            m["dx"] = g("dexterityCancelSystemOnlyAddDexterity")
        if not m:
            return None
        sub = [x for x in (g(f"magicSubCategoryChange{i}") for i in (1, 2, 3)) if x]
        if sub:
            m["s"] = sub
        if g("magParamChange"):
            m["so"] = 1
        if g("miracleParamChange"):
            m["in"] = 1
        if g("wepParamChange"):
            m["w"] = g("wepParamChange")
        if g("triggerOnWepType"):
            m["t"] = g("triggerOnWepType")
        if g("throwAttackParamChange"):
            m["crit"] = 1
        why = []
        if g("enemyStateInfoTrigger"):
            why.append("against afflicted enemies")
        if g("invocationConditionsStateChange1") or g("invocationConditionsStateChange2"):
            why.append("in a certain state")
        if g("conditionHp") > 0 or g("conditionHpRate") > 0:
            why.append("at certain HP")
        if 1 < g("wepTypeTriggerCount") < 10:
            why.append("with 3+ of that weapon type equipped")
            m["wt"] = g("wepTypeTrigger")
        if why:
            m["if"] = why[0]
        return m

    def tiers(self, row):
        """Attack rates of a buff the game's scripts raise a step per kill (Night Invaders, evergaol prisoners): the rows right
        after it in the same category and priority, which replace one another, each compounding the first.
        [rate after 1, 2, ... kills], or None."""
        S = self.p("SpEffectParam")
        same = lambda r: r in S and all(S.get(r, f) == S.get(row, f) for f in ("spCategory", "categoryPriority"))
        rates, r = [], row
        while same(r) and len(rates) < 20:
            m = self.modifier(r)
            if not m or "r" not in m or (rates and m["r"] == rates[-1]):
                break
            rates.append(m["r"])
            r += 1
        if len(rates) < 2 or not all(isinstance(x, (int, float)) for x in rates):
            return None
        compounding = all(abs(x - rates[0] ** (n + 1)) < 0.002 * (n + 1) for n, x in enumerate(rates))
        return rates if compounding else None

    def relic_effects(self, ids):
        """{effect id: [modifiers]}. Modifiers only reached through a trigger (after being hit, every few seconds ...) are conditional."""
        A, S = self.p("AttachEffectParam"), self.p("SpEffectParam")
        out = {}
        for i in sorted(ids):
            if i not in A:
                continue
            mods, seen = [], set()
            queue = [(A.get(i, f), False, None) for f in ("passiveSpEffectId_1", "passiveSpEffectId_2", "passiveSpEffectId_3", "permanentSpEffectId")]
            scripted = A.get(i, "permanentSpEffectId")  # applied by the game's scripts, e.g. on a kill
            while queue:
                row, chained, via = queue.pop(0)
                if row <= 0 or row in seen or row not in S or len(seen) > 24:
                    continue
                seen.add(row)
                m = self.modifier(row)
                if m and row == scripted and (per := self.tiers(row)):
                    m["per"] = per
                if m and chained:
                    m.pop("sb", None), m.pop("sd", None)
                    m.setdefault("if", "when triggered")
                    # A triggered drop in attack power is something done to the enemy
                    if max(m["r"] if isinstance(m.get("r"), list) else [m.get("r", 1)]) < 1 or not set(m) - {"if", "s", "so", "in", "w", "t"}:
                        m = None
                    # Given by landing a hit of these kinds (chain finishers ...): on: [[kinds], seconds it lasts]
                    elif via:
                        m["on"] = [via, round(S.get(row, "effectEndurance"), 3)]
                if m:
                    mods.append(m)
                hit_by = [x for x in (S.get(row, f"magicSubCategoryChange{k}") for k in (1, 2, 3)) if x > 0]
                for f in ("replaceSpEffectId", "cycleOccurrenceSpEffectId", "atkOccurrenceSpEffectId", "accumuOverFireId", "applyIdOnGetSoul"):
                    queue.append((S.get(row, f), True, hit_by if f == "atkOccurrenceSpEffectId" and hit_by else None))
            # "Successive attacks ..." climbs through tiers that replace each other: keep the top one
            tiers = collections.defaultdict(list)
            for m in mods:
                if m.get("if") == "when triggered" and "r" in m:
                    tiers[json.dumps({k: v for k, v in m.items() if k != "r"}, sort_keys=True)].append(m)
            for same in tiers.values():
                top = max(same, key=lambda m: max(m["r"]) if isinstance(m["r"], list) else m["r"])
                mods = [m for m in mods if m is top or not any(m is x for x in same)]
                # Its tiers come from hit counters: each passive counts points per hit, loses one every motionInterval
                # seconds without a gain, and past its threshold gives its tier's buff for a while. acc: [[points, rate,
                # seconds the buff lasts, seconds per point lost]]
                acc = []
                for f in ("passiveSpEffectId_1", "passiveSpEffectId_2", "passiveSpEffectId_3"):
                    p = A.get(i, f)
                    if p not in S or S.get(p, "accumuOverVal") <= 0:
                        continue
                    fire = S.get(p, "accumuOverFireId")
                    fm = self.modifier(fire) if fire in S else None
                    if fm and "r" in fm:
                        rate = max(fm["r"]) if isinstance(fm["r"], list) else fm["r"]
                        acc.append([S.get(p, "accumuOverVal"), round(rate, 4), round(S.get(fire, "effectEndurance"), 3), round(S.get(p, "motionInterval"), 3)])
                if len(acc) >= 2:
                    top["acc"] = sorted(acc)
            hit = A.get(i, "onHitSpEffect")
            on_hit = self.modifier(hit) if hit in S else None
            if on_hit and "sb" in on_hit:
                mods.append({"sb": on_hit["sb"]})
            if mods:
                out[i] = mods
        return out

    def start_arts(self, ids):
        """{relic effect id: skill it puts on the starting armament}."""
        A, S = self.p("AttachEffectParam"), self.p("SpEffectParam")
        out = {}
        for i in sorted(ids):
            row = A.get(i, "passiveSpEffectId_1") if i in A else -1
            if row in S and S.get(row, "startSwordArtsId") > 0:
                out[i] = S.get(row, "startSwordArtsId")
        return out

    def stat_swaps(self, names):
        """{relic effect id: attribute changes at level 15} for "[Scholar] Improved ..., Reduced ..." effects, found by which
        attributes go up and down. The game stores them per Nightfarer as signed bytes, up to level 12."""
        H = self.p("HeroStatusParam")
        stats = ("Vigor", "Mind", "Endurance", "Strength", "Dexterity", "Intelligence", "Faith", "Arcane")
        signed = lambda v: v - 256 if v > 127 else v
        rows = {}
        for r in H.rows:
            if 300000 <= r < 310000:
                key = (r - 300000) // 100
                if key not in rows or H.get(r, "totalLevel") > rows[key][0]:
                    rows[key] = (H.get(r, "totalLevel"), [signed(H.get(r, f"stat{s}")) for s in stats])
        heroes = [h["n"] for h in self.heroes().values()]
        out = {}
        for i, name in names.items():
            m = re.match(r"\[(\w+)\] Improved (.+), Reduced (.+)$", name)
            if not m or m.group(1) not in heroes:
                continue
            up, down = ({s for s in stats if s in part} for part in m.groups()[1:])
            for key, (_, change) in rows.items():
                if key // 10 == heroes.index(m.group(1)) and {s for s, v in zip(stats, change) if v > 0} == up and {s for s, v in zip(stats, change) if v < 0} == down:
                    out[i] = change
        return out

    def build(self, effect_ids, effect_names, menu=None):
        A = self.p("AttachEffectParam")
        arts = self.start_arts(effect_ids)
        weapons, movesets, skills = self.weapons(sorted(set(arts.values())))
        effects = self.relic_effects(effect_ids)
        for i, change in self.stat_swaps(effect_names).items():
            effects.setdefault(i, []).append({"st": change})
        for i, m in self.skill_rates(effect_ids, effect_names).items():
            effects.setdefault(i, []).append(m)
        hero_moves = self.hero_moves(menu or {})
        spells = self.spells()
        hits = [h for m in movesets.values() for x in m for h in x["h"]] + [h for s in skills.values() for h in s["h"]] + [h for e in hero_moves.values() for m in e.values() for h in m.get("h", [])]
        aec = {w["ae"] for w in weapons} | {h["a"] for h in hits if "a" in h}
        curves = {c for w in weapons for c in w["ct"]} | {c for w in weapons for c in w.get("sg", {}).values()} | {100, 101, 104}  # max HP from Vigor, FP from Mind, stamina from Endurance
        return {
            "source": self.label, "heroes": self.heroes(), "curves": self.curves(curves), "scaling": self.element_scaling(aec),
            "moves": {**{k: label for k, label, _, _ in MOVES}, **dict(FIRST.values()), **{k: label for k, label, _ in CRITS}}, "weapons": weapons, "movesets": movesets, "skills": skills, "spells": spells,
            "effects": effects, "startArts": arts, "heroMoves": hero_moves,
            "effectIcons": {i: icon for i in sorted(effects) if i in A and (icon := A.get(i, "statusIconId")) > 0},
            **({"enemies": enemies} if (enemies := self.enemies()) else {}),
        }


def main():
    gd = json.load(open(os.path.join(DATA, "game-data.json"), encoding="utf-8"))
    ids = {int(i) for i in gd["effectIdToKey"]}
    mmv_names = os.path.join(DATA, "mmv-names.json")
    if os.path.exists(mmv_names):
        ids |= {int(i) for i in json.load(open(mmv_names, encoding="utf-8"))["effects"]}
    archives = Archives()
    jobs = [("vanilla", Extract(os.path.join(GAME, "regulation.bin"), archives.read("/chr/c0000.anibnd.dcx"),
                                archives.read("/msg/engus/item_dlc01.msgbnd.dcx"), "Nightreign"))]
    for mod in sorted(glob.glob(os.path.join(os.path.expanduser("~"), "Games", "MMV", "*", "mod")))[:1]:
        read = lambda *p: open(os.path.join(mod, *p), "rb").read()
        jobs.append(("mmv", Extract(os.path.join(mod, "regulation.bin"), read("chr", "c0000.anibnd.dcx"),
                                    read("msg", "engus", "item_dlc01.msgbnd.dcx"), f"More Map Variations ({os.path.basename(os.path.dirname(mod))})")))
    menu = {}
    for k, v in bnd4(undcx(archives.read("/msg/engus/menu_dlc01.msgbnd.dcx"))).items():
        if k.startswith("CL_MenuText"):
            menu.update({i: t for i, t in read_fmg(v).items() if t})
    names = {int(i): gd["effects"][str(k)]["name"] for i, k in gd["effectIdToKey"].items()}
    if os.path.exists(mmv_names):
        for i, e in json.load(open(mmv_names, encoding="utf-8"))["effects"].items():
            names.setdefault(int(i), e if isinstance(e, str) else e.get("name", ""))
    for name, x in jobs:
        data = x.build(ids, names, menu)
        path = os.path.join(DATA, f"combat-{name}.json")
        with open(path, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
        print(f"{name}: {len(data['weapons'])} weapons, {len(data['movesets'])} movesets, {len(data['skills'])} skills, "
              f"{len(data['spells'])} spells, {len(data['effects'])} relic effects, {os.path.getsize(path) // 1024} KB {dict(x.skipped)}")


if __name__ == "__main__":
    main()
