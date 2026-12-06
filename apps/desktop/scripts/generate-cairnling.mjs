/** Editable vector rig. Run from any directory: node scripts/generate-cairnling.mjs */
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const output = fileURLToPath(
  new URL("../src/renderer/src/features/desktop-pet/assets/", import.meta.url),
);
const palette = {
  mint: "#BCEED9",
  shade: "#A6DFC9",
  teal: "#397B69",
  ink: "#193B34",
  cheek: "#E3FAEE",
};
const segments = {
  idle: [0, 180],
  walk: [180, 216],
  curious: [216, 306],
  working: [306, 426],
  sleep: [426, 606],
  celebrate: [606, 690],
  held: [690, 780],
  "sleep-in": [780, 789],
  "sleep-out": [789, 798],
  "working-in": [798, 807],
  "working-out": [807, 816],
  waiting: [816, 996],
  "waiting-in": [996, 1005],
  "waiting-out": [1005, 1014],
};
const total = 1014;
const poses = Object.keys(segments).filter((name) => !name.includes("-"));
const color = (hex) =>
  hex
    .slice(1)
    .match(/../g)
    .map((v) => parseInt(v, 16) / 255);
const fixed = (k) => ({ a: 0, k });
const group = (name, anchor, children, visibility = {}) => ({
  name,
  anchor,
  children,
  ...visibility,
});
const path = (name, d, fill, stroke) => ({ name, d, fill, stroke });
const ellipse = (name, x, y, rx, ry, fill) => ({
  name,
  ellipse: [x, y, rx, ry],
  fill,
});
const rig = group(
  "rig",
  [128, 222],
  [
    group(
      "shadow",
      [128, 226],
      [ellipse("ground", 128, 226, 83, 6, "#D7E3D0")],
    ),
    group(
      "pet",
      [124, 218],
      [
        group(
          "tail",
          [178, 198],
          [
            path(
              "tail-mint",
              "M 173 204 C 196 193 200 166 234 150 C 239 149 242 181 236 198 C 229 219 205 224 174 219 Z",
              palette.mint,
            ),
            path(
              "tail-tip",
              "M 211 162 C 220 156 229 152 234 150 C 238 150 241 166 240 178 L 230 186 L 227 176 L 218 180 L 216 170 L 207 171 Z",
              palette.teal,
            ),
          ],
        ),
        group(
          "left-foot",
          [89, 218],
          [ellipse("left-foot-pad", 89, 219, 13, 7, palette.ink)],
        ),
        group(
          "right-foot",
          [159, 218],
          [ellipse("right-foot-pad", 159, 219, 13, 7, palette.ink)],
        ),
        group(
          "body",
          [124, 215],
          [
            group(
              "left-ear",
              [78, 109],
              [
                path(
                  "left-ear-shell",
                  "M 66 124 C 48 111 39 72 43 55 C 46 42 92 59 109 80 Z",
                  palette.mint,
                ),
                path(
                  "left-ear-inner",
                  "M 62 110 C 52 96 48 70 49 62 C 51 54 78 70 88 82 C 76 91 68 101 62 110 Z",
                  palette.teal,
                ),
              ],
            ),
            group(
              "right-ear",
              [171, 108],
              [
                path(
                  "right-ear-shell",
                  "M 139 80 C 158 62 198 45 204 54 C 210 65 201 105 183 123 Z",
                  palette.mint,
                ),
                path(
                  "right-ear-inner",
                  "M 160 82 C 175 71 197 58 199 62 C 202 71 194 99 184 110 C 178 96 168 88 160 82 Z",
                  palette.teal,
                ),
              ],
            ),
            path(
              "body-base",
              "M 63 113 C 72 88 94 74 124 75 C 160 72 181 87 190 114 C 197 134 204 171 200 191 C 197 211 181 222 125 222 C 75 223 55 215 52 196 C 49 176 55 135 63 113 Z",
              palette.shade,
            ),
            path(
              "body-mint",
              "M 63 112 C 72 88 94 74 124 75 C 160 72 181 87 190 114 C 197 134 202 171 198 191 C 195 209 176 219 125 219 C 77 220 55 211 52 192 C 50 173 56 132 63 112 Z",
              palette.mint,
            ),
            group(
              "left-paw",
              [58, 173],
              [
                path(
                  "left-paw-tip",
                  "M 58 167 C 51 173 44 185 49 191 C 54 198 64 190 63 182 Z",
                  palette.teal,
                ),
                path(
                  "left-paw-mint",
                  "M 58 163 C 53 168 45 180 49 185 C 53 192 65 184 64 177 Z",
                  palette.mint,
                ),
              ],
            ),
            group(
              "right-paw",
              [190, 173],
              [
                path(
                  "right-paw-tip",
                  "M 190 167 C 197 173 204 185 199 191 C 194 198 184 190 185 182 Z",
                  palette.teal,
                ),
                path(
                  "right-paw-mint",
                  "M 190 163 C 195 168 203 180 199 185 C 195 192 183 184 184 177 Z",
                  palette.mint,
                ),
              ],
            ),
            group(
              "face",
              [124, 150],
              [
                ellipse("left-cheek", 82, 160, 10, 6.5, palette.cheek),
                ellipse("right-cheek", 167, 160, 10, 6.5, palette.cheek),
                group(
                  "left-eye",
                  [97, 146],
                  [ellipse("left-eye-oval", 97, 146, 5.5, 10, palette.ink)],
                ),
                group(
                  "right-eye",
                  [152, 146],
                  [ellipse("right-eye-oval", 152, 146, 5.5, 10, palette.ink)],
                ),
                group(
                  "sleep-eyes",
                  [124, 148],
                  [
                    path(
                      "left-closed",
                      "M 92 147 C 94 153 100 153 102 147",
                      null,
                      palette.ink,
                    ),
                    path(
                      "right-closed",
                      "M 147 147 C 149 153 155 153 157 147",
                      null,
                      palette.ink,
                    ),
                  ],
                ),
                group(
                  "happy-eyes",
                  [124, 146],
                  [
                    path(
                      "left-happy",
                      "M 92 149 C 92 139 102 139 102 149",
                      null,
                      palette.ink,
                    ),
                    path(
                      "right-happy",
                      "M 147 149 C 147 139 157 139 157 149",
                      null,
                      palette.ink,
                    ),
                  ],
                ),
                path(
                  "smile",
                  "M 120 157 C 122 160 127 160 130 157",
                  null,
                  palette.ink,
                ),
              ],
            ),
          ],
        ),
      ],
    ),
  ],
);

// Font-free sleep letters stay crisp at the pet's native 88px size.
function sleepZ(index, x, y, width, height) {
  const bar = width > 16 ? 4 : 3;
  return path(
    `nap-z-${index}`,
    `M ${x} ${y} L ${x + width} ${y} L ${x + width} ${y + bar} L ${x + bar} ${y + height - bar} L ${x + width} ${y + height - bar} L ${x + width} ${y + height} L ${x} ${y + height} L ${x} ${y + height - bar} L ${x + width - bar} ${y + bar} L ${x} ${y + bar} Z`,
    palette.teal,
  );
}

// A belly-down pose has its own silhouette, not a vertically scaled standing fox.
// The head rests on the paws, with a raised tail curling over the back.
const sleeping = group(
  "nap",
  [128, 224],
  [
    group(
      "nap-body",
      [159, 222],
      [
        ellipse("nap-belly-shade", 155, 204, 66, 21, palette.shade),
        path(
          "nap-belly",
          "M 96 205 C 98 166 139 154 171 162 C 203 165 221 188 217 207 C 216 221 194 224 154 224 C 120 224 101 219 96 205 Z",
          palette.mint,
        ),
        group(
          "nap-tail",
          [186, 211],
          [
            path(
              "nap-tail-mint",
              "M 178 207 C 198 209 215 196 216 178 C 218 155 205 134 186 124 C 179 120 170 119 167 123 C 159 137 159 153 169 164 C 179 175 187 179 185 190 C 182 198 173 199 170 207 C 168 213 173 217 178 217 Z",
              palette.shade,
            ),
            path(
              "nap-tail-tip",
              "M 167 123 C 171 117 191 125 201 138 L 192 145 L 184 139 L 182 151 L 174 146 L 168 155 C 160 146 162 134 167 123 Z",
              palette.teal,
            ),
          ],
        ),
      ],
    ),
    ellipse("nap-left-paw", 57, 221, 22, 8, palette.shade),
    ellipse("nap-right-paw", 114, 221, 23, 8, palette.shade),
    group(
      "nap-head",
      [86, 216],
      [
        group(
          "nap-left-ear",
          [48, 169],
          [
            path(
              "nap-left-ear-shell",
              "M 43 183 C 30 172 22 145 28 138 C 34 133 61 147 72 160 Z",
              palette.mint,
            ),
            path(
              "nap-left-ear-inner",
              "M 45 173 C 36 166 31 150 33 146 C 39 146 52 153 58 160 Z",
              palette.teal,
            ),
          ],
        ),
        group(
          "nap-right-ear",
          [120, 170],
          [
            path(
              "nap-right-ear-shell",
              "M 103 155 C 116 139 139 128 145 134 C 151 141 144 167 129 181 Z",
              palette.mint,
            ),
            path(
              "nap-right-ear-inner",
              "M 117 158 C 122 151 135 141 139 141 C 140 147 137 159 130 169 Z",
              palette.teal,
            ),
          ],
        ),
        path(
          "nap-head-shade",
          "M 35 176 C 44 151 67 145 88 147 C 119 144 137 160 142 183 C 150 204 133 220 88 221 C 47 222 22 204 35 176 Z",
          palette.shade,
        ),
        path(
          "nap-head-mint",
          "M 34 176 C 43 151 67 145 88 147 C 118 144 136 160 141 181 C 149 200 132 216 87 216 C 49 217 23 202 34 176 Z",
          palette.mint,
        ),
        ellipse("nap-left-cheek", 48, 196, 10, 5, palette.cheek),
        ellipse("nap-right-cheek", 122, 196, 10, 5, palette.cheek),
        path(
          "nap-left-eye",
          "M 53 184 C 58 190 65 190 70 184",
          null,
          palette.ink,
        ),
        path(
          "nap-right-eye",
          "M 103 184 C 108 190 115 190 120 184",
          null,
          palette.ink,
        ),
        path("nap-smile", "M 82 197 C 84 201 89 201 92 197", null, palette.ink),
      ],
    ),
    // Paw tips in front make the head-on-paws contact readable even at 88px.
    ellipse("nap-left-paw-tip", 57, 223, 17, 5, palette.mint),
    ellipse("nap-right-paw-tip", 114, 223, 18, 5, palette.mint),
    sleepZ(1, 49, 120, 12, 14),
    sleepZ(2, 73, 98, 14, 16),
    sleepZ(3, 101, 73, 16, 19),
    sleepZ(4, 133, 46, 19, 22),
  ],
  { visibleIn: ["sleep"] },
);

// Three-quarter laptop: keyboard behind the paws, screen back in front of them.
// The paws are separate wrists so the two-handed typing rhythm stays legible.
const workstation = group(
  "desk",
  [145, 225],
  [
    path(
      "desk-base",
      "M 80 204 L 147 190 L 213 207 L 143 230 L 80 216 C 76 215 75 208 80 204 Z",
      "#244C45",
    ),
    path(
      "desk-keyboard",
      "M 80 204 L 147 190 L 207 205 L 142 222 L 80 210 Z",
      "#70AD9B",
    ),
    path("desk-keys-back", "M 101 203 L 148 196 L 177 203", null, "#397B69"),
    path("desk-keys-front", "M 98 208 L 141 201 L 164 207", null, "#397B69"),
    path(
      "desk-trackpad",
      "M 117 213 L 138 209 L 151 213 L 134 218 Z",
      palette.shade,
    ),
    group(
      "desk-left-paw",
      [82, 179],
      [
        path(
          "desk-left-paw-shade",
          "M 76 174 C 73 188 85 201 103 205 C 114 208 121 203 117 197 C 112 190 100 193 95 181 Z",
          palette.shade,
        ),
        path(
          "desk-left-paw-mint",
          "M 78 173 C 75 185 87 197 104 201 C 113 204 119 200 115 195 C 111 190 101 190 97 180 Z",
          palette.mint,
        ),
      ],
    ),
    group(
      "desk-right-paw",
      [164, 176],
      [
        path(
          "desk-right-paw-shade",
          "M 168 174 C 180 184 164 199 148 202 C 137 204 129 200 133 194 C 137 188 152 187 155 178 Z",
          palette.shade,
        ),
        path(
          "desk-right-paw-mint",
          "M 166 171 C 177 181 162 195 148 198 C 139 200 132 197 137 192 C 142 188 151 185 155 176 Z",
          palette.mint,
        ),
      ],
    ),
    group(
      "desk-screen",
      [167, 213],
      [
        path(
          "desk-lid-edge",
          "M 157 161 L 222 148 C 227 147 230 150 228 156 L 212 207 C 211 210 209 212 206 213 L 142 228 C 138 229 136 226 138 221 L 151 168 C 152 164 154 162 157 161 Z",
          "#244C45",
        ),
        path(
          "desk-lid",
          "M 159 165 L 221 153 C 223 153 224 154 223 157 L 209 204 C 208 207 207 208 204 208 L 143 223 L 156 170 C 156 167 157 166 159 165 Z",
          "#397B69",
        ),
        path("desk-lid-highlight", "M 159 167 L 219 155", null, "#70AD9B"),
        // A tiny terminal caret, not a brand mark.
        path(
          "desk-terminal",
          "M 176 183 L 183 187 L 174 193",
          null,
          palette.cheek,
        ),
        path("desk-terminal-line", "M 184 193 L 191 191", null, palette.cheek),
      ],
    ),
  ],
  { visibleIn: ["working"] },
);

const standing = rig.children.find((node) => node.name === "pet");
standing.hiddenIn = ["sleep"];
const body = standing.children.find((node) => node.name === "body");
for (const node of body.children) {
  if (node.name === "left-paw") node.hiddenIn = ["working"];
  if (node.name === "right-paw") node.hiddenIn = ["working", "waiting"];
}
// An open, raised paw and a font-free question bubble read as "your turn",
// rather than the sleepy waiting pose used by some imported sprite packages.
body.children.push(group("waiting-paw", [185, 164], [
  path("waiting-paw-shade", "M 181 161 C 189 168 202 167 210 154 C 215 147 222 136 225 139 C 232 151 223 166 211 174 C 198 182 187 179 181 173 Z", palette.shade),
  path("waiting-paw-mint", "M 181 158 C 189 166 201 163 207 151 C 211 144 219 133 223 136 C 229 145 220 160 208 169 C 195 176 187 174 181 168 Z", palette.mint),
], { visibleIn: ["waiting"] }));
const question = group("waiting-sign", [216, 52], [
  path("waiting-bubble", "M 198 25 L 234 25 C 242 25 246 31 246 39 L 246 62 C 246 70 240 75 232 75 L 208 75 L 192 86 L 195 74 C 187 72 184 68 184 60 L 184 40 C 184 30 189 25 198 25 Z", "#E4B967"),
  path("waiting-question", "M 207 42 C 207 33 224 32 225 42 C 226 49 215 49 215 57", null, palette.ink),
  ellipse("waiting-question-dot", 215, 65, 2.2, 2.2, palette.ink),
], { visibleIn: ["waiting"] });
const processing = group("work-progress", [124, 54], [
  ellipse("work-dot-1", 106, 54, 4.5, 4.5, palette.teal),
  ellipse("work-dot-2", 124, 54, 4.5, 4.5, palette.teal),
  ellipse("work-dot-3", 142, 54, 4.5, 4.5, palette.teal),
], { visibleIn: ["working"] });
rig.children.push(sleeping, workstation, processing, question);

// Cubic-only source paths keep SVG and Lottie geometry exactly in sync.
function lottiePath(d) {
  const tokens = d.match(/[MLCZ]|-?\d+(?:\.\d+)?/g);
  const v = [],
    i = [],
    o = [];
  let closed = false;
  for (let n = 0; n < tokens.length;) {
    const cmd = tokens[n++];
    if (cmd === "Z") {
      closed = true;
      continue;
    }
    if (cmd === "M" || cmd === "L") {
      v.push([Number(tokens[n++]), Number(tokens[n++])]);
      i.push([0, 0]);
      o.push([0, 0]);
    } else if (cmd === "C") {
      const c1 = [Number(tokens[n++]), Number(tokens[n++])];
      const c2 = [Number(tokens[n++]), Number(tokens[n++])];
      const p = [Number(tokens[n++]), Number(tokens[n++])];
      const prev = v.at(-1);
      o[o.length - 1] = [c1[0] - prev[0], c1[1] - prev[1]];
      v.push(p);
      i.push([c2[0] - p[0], c2[1] - p[1]]);
      o.push([0, 0]);
    } else throw new Error(`Unsupported path command ${cmd}`);
  }
  return { v, i, o, c: closed };
}

// Every segment has a self-contained pose and identical loop endpoints.
// Transforms are relative to each named group's anchor; eyes never scale the face.
function motion(mode, name, prop, base) {
  const constant = (value) => [
    [0, value],
    [1, value],
  ];
  const keys = (...values) => values;
  const eye = name === "left-eye" || name === "right-eye";
  if (mode === "waiting") {
    if (name === "body" && prop === "r")
      return keys([0, -5], [0.5, -7], [1, -5]);
    if (name === "waiting-paw" && prop === "r")
      return keys([0, -4], [0.35, 5], [0.7, -4], [1, -4]);
    if (name === "waiting-sign" && prop === "p")
      return keys([0, base], [0.5, [base[0], base[1] - 2, 0]], [1, base]);
    if (name === "face" && prop === "p") return constant([base[0], base[1] - 2, 0]);
  }
  if (name.startsWith("work-dot-") && prop === "o" && mode === "working") {
    const phase = (Number(name.slice(-1)) - 1) * 0.2;
    return keys([0, 35], ...(phase ? [[phase, 35]] : []),
      [phase + 0.12, 100], [phase + 0.28, 35], [1, 35]);
  }
  if (name === "desk-terminal-line" && prop === "o" && mode === "working")
    return keys([0, 100], [0.35, 100], [0.4, 0], [0.65, 0], [0.7, 100], [1, 100]);
  if (prop === "o") {
    if (eye)
      return constant(mode === "sleep" || mode === "celebrate" ? 0 : 100);
    if (name === "sleep-eyes") return constant(mode === "sleep" ? 100 : 0);
    if (name === "happy-eyes") return constant(mode === "celebrate" ? 100 : 0);
  }
  if (name === "body" && prop === "s") {
    if (mode === "working")
      return keys(
        [0, [100, 97, 100]],
        [0.5, [101, 98, 100]],
        [1, [100, 97, 100]],
      );
    if (mode === "walk")
      return keys(
        [0, [101, 98, 100]],
        [0.25, [98, 103, 100]],
        [0.5, [101, 98, 100]],
        [0.75, [98, 103, 100]],
        [1, [101, 98, 100]],
      );
    if (mode === "celebrate")
      return keys(
        [0, [100, 100, 100]],
        [0.15, [110, 85, 100]],
        [0.3, [92, 110, 100]],
        [0.53, [100, 100, 100]],
        [0.72, [111, 86, 100]],
        [0.86, [98, 103, 100]],
        [1, [100, 100, 100]],
      );
    if (mode === "held") return constant([94, 108, 100]);
    return keys(
      [0, [100, 100, 100]],
      [0.5, [101, 102, 100]],
      [1, [100, 100, 100]],
    );
  }
  if (name === "pet" && prop === "p" && mode === "sleep")
    return constant([base[0], base[1] + 24, 0]);
  if (name === "nap" && prop === "p" && mode !== "sleep")
    return constant([base[0], base[1] - 18, 0]);
  if (name === "nap-body" && prop === "s" && mode === "sleep")
    return keys([0, base], [0.45, [101, 104, 100]], [1, base]);
  if (name === "nap-head" && prop === "r" && mode === "sleep")
    return keys([0, -2], [0.45, -1], [1, -2]);
  if (name === "nap-head" && prop === "p" && mode === "sleep")
    return keys([0, base], [0.45, [base[0], base[1] - 1.5, 0]], [1, base]);
  if (name === "nap-tail" && prop === "r" && mode === "sleep")
    return keys([0, 0], [0.7, 0], [0.8, -4], [0.9, 1], [1, 0]);
  if (name.startsWith("nap-z-") && mode === "sleep") {
    const phase = (Number(name.slice(-1)) - 1) * 0.1;
    const start = phase
      ? [
          [0, base],
          [phase, base],
        ]
      : [[0, base]];
    if (prop === "p")
      return keys(
        ...start,
        [phase + 0.6, [base[0] + 8, base[1] - 16, 0]],
        [phase + 0.62, base],
        [1, base],
      );
    if (prop === "o")
      return keys(
        [0, 0],
        ...(phase ? [[phase, 0]] : []),
        [phase + 0.12, 80],
        [phase + 0.42, 80],
        [phase + 0.6, 0],
        [1, 0],
      );
  }
  if (name.startsWith("nap-") && name.endsWith("-ear") && prop === "r")
    return constant(0);
  if (name === "desk" && prop === "p" && mode !== "working")
    return constant([base[0], base[1] + 12, 0]);
  if (name === "face" && prop === "p" && mode === "working")
    return keys(
      [0, [base[0] + 4, base[1] + 4, 0]],
      [0.5, [base[0] + 5, base[1] + 5, 0]],
      [1, [base[0] + 4, base[1] + 4, 0]],
    );
  if (name === "body" && prop === "r" && mode === "working")
    return keys([0, 2], [0.5, 3], [1, 2]);
  if (name.startsWith("desk-") && name.endsWith("-paw") && prop === "r") {
    if (mode !== "working") return constant(0);
    const left = name === "desk-left-paw";
    // Four alternating taps, a little reading pause, then two more taps.
    return left
      ? [
          [0, 0],
          [0.08, 9],
          [0.16, 0],
          [0.24, 9],
          [0.32, 0],
          [0.4, 8],
          [0.48, 0],
          [0.64, 0],
          [0.72, 9],
          [0.8, 0],
          [0.9, 0],
          [1, 0],
        ]
      : [
          [0, 0],
          [0.08, 0],
          [0.16, -10],
          [0.24, 0],
          [0.32, -9],
          [0.4, 0],
          [0.48, -10],
          [0.56, 0],
          [0.72, 0],
          [0.8, -9],
          [0.88, 0],
          [1, 0],
        ];
  }
  if (name === "pet" && prop === "p" && mode === "celebrate")
    return keys(
      [0, base],
      [0.18, base],
      [0.4, [base[0], base[1] - 38, 0]],
      [0.68, base],
      [1, base],
    );
  if (name === "shadow" && prop === "s" && mode === "celebrate")
    return keys(
      [0, base],
      [0.18, base],
      [0.4, [65, 65, 100]],
      [0.68, base],
      [1, base],
    );
  if (name === "body" && prop === "r" && mode === "curious")
    return keys([0, 0], [0.3, -10], [0.7, -10], [1, 0]);
  if (name === "pet" && prop === "r" && mode === "held")
    return keys([0, -5], [0.5, 5], [1, -5]);
  if (name === "tail" && prop === "r") {
    const range =
      mode === "sleep"
        ? [9, 13]
        : mode === "celebrate" || mode === "walk"
          ? [-12, 14]
          : [-3, 5];
    return keys([0, range[0]], [0.5, range[1]], [1, range[0]]);
  }
  if (name.endsWith("-ear") && prop === "r") {
    const sign = name === "left-ear" ? 1 : -1;
    if (mode === "sleep") return constant(-12 * sign);
    if (mode === "walk")
      return keys([0, -4 * sign], [0.5, 6 * sign], [1, -4 * sign]);
    return keys(
      [0, 0],
      [0.6, 0],
      [0.67, 9 * sign],
      [0.75, -3 * sign],
      [0.85, 0],
      [1, 0],
    );
  }
  if (name.endsWith("-foot") && prop === "p" && mode === "walk") {
    const sign = name === "left-foot" ? 1 : -1;
    return keys(
      [0, [base[0] - sign * 5, base[1], 0]],
      [0.25, [base[0], base[1] - (sign > 0 ? 7 : 0), 0]],
      [0.5, [base[0] + sign * 5, base[1], 0]],
      [0.75, [base[0], base[1] - (sign < 0 ? 7 : 0), 0]],
      [1, [base[0] - sign * 5, base[1], 0]],
    );
  }
  if (name.endsWith("-paw") && prop === "r") {
    const sign = name === "left-paw" ? 1 : -1;
    if (mode === "held") return constant(-25 * sign);
    if (mode === "celebrate")
      return keys(
        [0, 0],
        [0.3, -75 * sign],
        [0.5, -45 * sign],
        [0.65, -75 * sign],
        [1, 0],
      );
    if (mode === "walk")
      return keys([0, -12 * sign], [0.5, 15 * sign], [1, -12 * sign]);
    if (mode === "curious" && name === "right-paw")
      return keys(
        [0, 0],
        [0.3, 60],
        [0.4, 35],
        [0.5, 60],
        [0.6, 35],
        [0.7, 60],
        [1, 0],
      );
  }
  if (eye && prop === "s") {
    if (mode === "working")
      return keys(
        [0, [100, 72, 100]],
        [0.75, [100, 72, 100]],
        [0.8, [100, 8, 100]],
        [0.85, [100, 72, 100]],
        [1, [100, 72, 100]],
      );
    return keys(
      [0, base],
      [0.68, base],
      [0.7, [100, 8, 100]],
      [0.73, base],
      [1, base],
    );
  }
  return constant(base);
}

function clipMotion(mode, name, prop, base, visibleIn) {
  const poseKeys = (pose) =>
    prop === "o" && !visibleIn.includes(pose)
      ? [
          [0, 0],
          [1, 0],
        ]
      : motion(pose, name, prop, base);
  if (!mode.includes("-")) return poseKeys(mode);
  const [pose, direction] = mode.split("-");
  const from = direction === "in" ? "idle" : pose;
  const to = direction === "in" ? pose : "idle";
  return [
    [0, poseKeys(from)[0][1]],
    [1, poseKeys(to)[0][1]],
  ];
}

function animated(name, prop, base, visibleIn = poses) {
  const frames = Object.entries(segments).flatMap(([mode, [start, end]]) =>
    clipMotion(mode, name, prop, base, visibleIn).map(([at, value]) => ({
      // A final hold frame prevents interpolation into the next state's pose.
      t: start + at * (end - start - 0.01),
      s: Array.isArray(value) ? value : [value],
      // Strong ease-out for settling/waking; ease-in-out for ambient loops.
      i: { x: [mode.includes("-") ? 0.32 : 0.175], y: [1] },
      o: {
        x: [mode.includes("-") ? 0.23 : 0.77],
        y: [mode.includes("-") ? 1 : 0],
      },
      ...(at === 1 ? { h: 1 } : {}),
    })),
  );
  if (
    frames.every((f) => JSON.stringify(f.s) === JSON.stringify(frames[0].s))
  ) {
    return fixed(Array.isArray(base) ? frames[0].s : frames[0].s[0]);
  }
  return { a: 1, k: frames };
}

let index = 0;
const layers = [];
function visit(node, parent, visibilityName, visibleIn = poses) {
  // Lottie null layers pass transforms, not opacity, to their children.
  // Put expression visibility on the drawable leaves as well as the rig group.
  if (["left-eye", "right-eye", "sleep-eyes", "happy-eyes"].includes(node.name))
    visibilityName = node.name;
  visibleIn = visibleIn.filter(
    (mode) =>
      (!node.visibleIn || node.visibleIn.includes(mode)) &&
      !node.hiddenIn?.includes(mode),
  );
  const ind = ++index;
  const anchor = node.anchor ? [...node.anchor, 0] : [0, 0, 0];
  const layer = {
    ddd: 0,
    ind,
    ty: node.children ? 3 : 4,
    nm: node.name,
    sr: 1,
    ...(parent ? { parent } : {}),
    ks: {
      a: fixed(anchor),
      p: animated(node.name, "p", anchor),
      s: animated(node.name, "s", [100, 100, 100]),
      r: animated(node.name, "r", 0),
      o: animated(visibilityName ?? node.name, "o", 100, visibleIn),
    },
    ao: 0,
    ip: 0,
    op: total,
    st: 0,
    bm: 0,
  };
  if (!node.children) {
    layer.shapes = [
      node.ellipse
        ? {
            ty: "el",
            p: fixed(node.ellipse.slice(0, 2)),
            s: fixed(node.ellipse.slice(2).map((v) => v * 2)),
            d: 1,
            nm: node.name,
          }
        : { ty: "sh", ks: fixed(lottiePath(node.d)), nm: node.name },
    ];
    if (node.fill)
      layer.shapes.push({
        ty: "fl",
        // Class the drawable, not the rig layer: gaze can move the eyes while
        // Lottie retains ownership of blinking and head/body transforms.
        ...(["left-eye-oval", "right-eye-oval"].includes(node.name)
          ? { cl: "cairnling-eye-gaze" }
          : {}),
        c: fixed(color(node.fill)),
        o: fixed(100),
        r: 1,
      });
    if (node.stroke)
      layer.shapes.push({
        ty: "st",
        c: fixed(color(node.stroke)),
        o: fixed(100),
        w: fixed(2.8),
        lc: 2,
        lj: 2,
      });
  }
  layers.push(layer);
  node.children?.forEach((child) =>
    visit(child, ind, visibilityName, visibleIn),
  );
}
visit(rig);
const animation = {
  v: "5.12.2",
  fr: 60,
  ip: 0,
  op: total,
  w: 256,
  h: 256,
  nm: "Cairnling",
  ddd: 0,
  assets: [],
  layers: layers.reverse(),
  markers: Object.entries(segments).map(([cm, [tm, end]]) => ({
    cm,
    tm,
    dr: end - tm,
  })),
};
function svg(node, pose, visibilityName) {
  if (node.visibleIn && !node.visibleIn.includes(pose) || node.hiddenIn?.includes(pose)) return "";
  if (["left-eye", "right-eye", "sleep-eyes", "happy-eyes"].includes(node.name)) visibilityName = node.name;
  const opacity = motion(pose, visibilityName ?? node.name, "o", 100)[0][1];
  if (!opacity) return "";
  const anchor = node.anchor ? [...node.anchor, 0] : [0, 0, 0];
  const position = motion(pose, node.name, "p", anchor)[0][1];
  const scale = motion(pose, node.name, "s", [100, 100, 100])[0][1];
  const rotation = motion(pose, node.name, "r", 0)[0][1];
  const transform = `translate(${position[0]} ${position[1]}) rotate(${rotation}) scale(${scale[0] / 100} ${scale[1] / 100}) translate(${-anchor[0]} ${-anchor[1]})`;
  if (node.children)
    return `<g id="${node.name}" transform="${transform}">${node.children.map((child) => svg(child, pose, visibilityName)).join("")}</g>`;
  const paint = `fill="${node.fill ?? "none"}"${node.stroke ? ` stroke="${node.stroke}" stroke-width="2.8" stroke-linecap="round"` : ""}`;
  const shape = node.ellipse
    ? `<ellipse id="${node.name}" cx="${node.ellipse[0]}" cy="${node.ellipse[1]}" rx="${node.ellipse[2]}" ry="${node.ellipse[3]}" ${paint}/>`
    : `<path id="${node.name}" d="${node.d}" ${paint}/>`;
  return `<g transform="${transform}" opacity="${opacity / 100}">${shape}</g>`;
}
mkdirSync(output, { recursive: true });
writeFileSync(`${output}cairnling.json`, `${JSON.stringify(animation)}\n`);
for (const pose of ["idle", "working", "waiting"]) {
  const suffix = pose === "idle" ? "" : `-${pose}`;
  writeFileSync(`${output}cairnling${suffix}.svg`,
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" role="img" aria-label="Cairnling, a mint fox-like desktop pet">${svg(rig, pose)}</svg>\n`);
}
writeFileSync(
  `${output}segments.json`,
  `${JSON.stringify(segments, null, 2)}\n`,
);
console.log(
  `Generated Cairnling: ${layers.length} vector layers, ${Object.keys(segments).length} motion segments, ${JSON.stringify(animation).length} bytes.`,
);
