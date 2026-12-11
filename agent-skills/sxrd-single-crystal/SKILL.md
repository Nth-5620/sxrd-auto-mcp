---
name: sxrd-single-crystal
description: Solve a small-molecule single-crystal structure from diffraction data with the sxrd MCP (SHELX). Use when the user has a .hkl/.ins/.res, asks to solve/refine a crystal structure, wants space group or formula, or mentions single-crystal XRD, SHELXT/SHELXL, CIF, or checkCIF. Walks a first-time user through intake questions before running anything.
---

# Solve a single crystal with the sxrd MCP

The sxrd MCP drives real SHELXT/SHELXL and keeps all files in the conversation folder
(`<cwd>/.crystal/`). Your job is to be the crystallographer the user is not: ask for what
only they know, read what the instrument already says, then run the pipeline.

## Step 0 — never guess chemistry

Before the first solve, establish these from the user **or** from files in the folder.
Ask in one short message, grouped, in plain language; do not ask for anything a report
already answers.

| Must come from the user | Must come from the data/report |
|---|---|
| synthesis precursors / expected elements | wavelength + radiation (Mo Kα etc.) |
| what the sample is supposed to be | unit cell + space group (or Laue class) |
| crystal appearance (colour, habit) | measurement temperature |
| goal (confirm identity? publish? checkCIF A/B = 0?) | data quality (resolution, completeness) |

Rules:
- If a report file exists, **read it** (`read` the folder) instead of asking.
- If the user cannot answer, say what you will assume and why.
- **Never infer the chemistry from file names.** Instrument files often carry operator initials or
  project codes (`250101ab_nc_0000000_1_0m.hkl` — `lu` here is an operator code, not lutetium).
  A low `⟨|E²−1|⟩` means a heavy atom dominates, which tells you *that* a heavy element is present,
  never *which* one. Ask the user.
- Record the answers in your reply before solving, e.g. `Assumed composition: Mn0.5Co0.5[C(CN)]3 · C3H4`.

## Step 1 — inspect the data before touching SHELX

```
crystal_menu show
crystal_menu select prep            # copies .ins/.hkl into .crystal/origindata
crystal_menu select hkl_health      # reflections, resolution, completeness
```
If there is **no .ins** (common with instrument exports), you must build one — see Step 2.

## Step 2 — build a valid .ins (this is where most failures come from)

When the folder has a `.hkl` but no usable `.ins`, **do not hand-write one**. Call the backed-in
generator, which renders and lints it deterministically:

```
crystal_menu select ins_build inputs={
  spaceGroup: "P-1",                          // short HM symbol: P-1, P21/c, Pm-3m, Fm-3m, Im-3m, C2/c…
  cell: "8.05 6.93 6.46 88 97 101",           // a b c alpha beta gamma
  formula: "C7 H5 Br O2",                     // every element in one formula unit
  Z: 2, wavelength: 0.71073, temperature: 173,
  userConfirmed: true,                     // REQUIRED — set only after you actually asked the user
  chemistrySource: "user said: 4-bromotoluene oxidised, C7H5BrO2"
}
# then:
crystal_menu select prep
crystal_menu select solve  →  solve_xt
```

The call needs a **chemistry basis** — one of these, in order of preference:

1. **An existing model or CIF in the folder** (resuming an interrupted project). If there is a `.cif`
   with `_chemical_formula_sum`, or a `.res` / an `.ins` that already contains atom lines, the chemistry
   is already on disk — just build from it, no need to ask the user again. The result says
   `chemistry basis: existing chemistry in folder: …`.
2. **The user told you.** Ask in one short message, then pass `userConfirmed:true` and
   `chemistrySource:"<their answer>"`.
3. **Nothing at all** — the call is refused. Ask the user.

Never invent an element. Guessing produces a structurally meaningless model (a real run filled in `Fe`
for an Mn/Co framework). If the user genuinely cannot say, ask whether they accept an explicit
assumption, then set `chemistrySource:"user says unknown, agreed to assume <X>"`.

If your `formula` differs in element inventory from the model already in the folder, the call still
succeeds but returns a `formula differs from …` warning — read it: it usually means you are about to
change the element assignment, which must be intentional.

If you must inspect or fix an .ins by hand, these facts hold (verified against real SHELXL runs,
not from memory):

1. **`HKLF 4` columns are `h k l F² σ(F²) status`, not F and σ(F).** Instrument `.hkl` files
   (SAINT/XPREP) already contain F². Never square them again and never write amplitudes into an
   HKLF 4 file.
2. **`CELL`** is `CELL wavelength a b c alpha beta gamma` — never a placeholder `1`.
3. **`UNIT`** = atoms per unit cell = Z × formula-unit content, in the same order as `SFAC`.
   A placeholder like `UNIT 266 266 …` (all equal) is wrong unless the formula really is that.
   Estimate: cell volume / 18 Å³ ≈ number of non-hydrogen atoms per cell.
4. **`LATT`** (verified by direct SHELXL runs): positive = centrosymmetric (SHELX adds inversion
   and closes the group), negative = non-centrosymmetric. `|LATT|` is the centring: 1 = P, 2 = I,
   3 = R, 4 = F, 5 = A, 6 = B, 7 = C. So P-1 → `LATT 1`, P1 → `LATT -1`, Pm-3m → `LATT 1`,
   Fm-3m → `LATT 4`, Im-3m → `LATT 2`.
5. **`SYMM`** lines are the non-identity *proper* operations (det = +1) only; inversion and
   improper operations come from `LATT`. Writing the full closed group doubles the operators.
6. `SFAC` must list every element actually present (including the heavy atom). Wrong `SFAC`
   (e.g. `SFAC C H Cd Cl N` for a Mn/Co cyanide framework) is the single most common cause
   of a "solved" structure with a nonsense formula.

Then: `crystal_menu select solve` → `solve_xt` (SHELXT). Pick the hand with the better
R1/Rweak and chemistry; `solve_xs` (SHELXS) is a fallback.

## Step 3 — interpret, don't just report numbers

- `R1` > 0.25 after SHELXT usually means wrong cell/space group/SFAC/UNIT, not bad luck.
- Check that the formula SHELXT found matches the chemistry you established in Step 0.
- Distinguish: atoms on special positions (occupancy < 1 is normal there) vs missing atoms.
- Run `structure_summary` / `structure_focus` for bonds, coordination and Q peaks.
- Refine before drawing conclusions: `refine` → `refine_n`.
- If the data are weak (few reflections), say so explicitly and mark the result
  "not publication grade" instead of over-interpreting.

## Step 4 — report to a non-expert

Answer the user's actual question first (is it the compound they expected?), then give:
space group, cell, formula, R1/wR2/GooF, and what is uncertain. Never present a model as
final when R1 is high, the data are incomplete, or atoms were not located.

## Safety

- Real, unpublished structures: keep `CRYSTAL_OFFLINE=1` (the MCP refuses to upload to
  CheckCIF). Only enable online CheckCIF when the data owner agrees.
- Never hand-write or patch `.ins`/`.res` outside the MCP tools, and never overwrite the
  user's original `.hkl` — work on copies under `.crystal/`.
