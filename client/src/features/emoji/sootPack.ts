/** The soot emoji pack. Generated together with its images in
 *  public/emoji/soot: don't edit by hand. */
export interface PackEmoji {
  /** The NIP-30 name, without colons. */
  code: string;
  label: string;
  /** sha256 of the PNG: its name on a Blossom server. */
  sha: string;
  /** Hashes of earlier drawings, still named by older posts. */
  earlier: readonly string[];
  /** The bundled image. */
  src: string;
  /** The same drawing, moving: once, from the still and back to it. */
  motion?: string;
}

export const SOOT_PACK: readonly PackEmoji[] = [
  { code: "soot_lurk", label: "lurking", sha: "b24154664ed15faf7f67e0504e39de35757002cc9422eb9f314f16919866ae4c", earlier: [], src: "/emoji/soot/lurk.png", motion: "/emoji/soot/motion/lurk.webp" },
  { code: "soot_stare", label: "staring", sha: "0c7e554df07cbde470343503f48cfa9eea947e6e53facaa393b035b53b08d4d6", earlier: [], src: "/emoji/soot/stare.png" },
  { code: "soot_side_eye", label: "side eye", sha: "fc4fe9985c5562c6dac052d6bb4c5937f71e274011840db9fe11d3aee37dca0f", earlier: [], src: "/emoji/soot/side_eye.png", motion: "/emoji/soot/motion/side_eye.webp" },
  { code: "soot_eyes", label: "watching", sha: "cc5062568d76bf153ab2a7ff9c52c800643180779e502720993c54816d7a91d4", earlier: [], src: "/emoji/soot/eyes.png", motion: "/emoji/soot/motion/eyes.webp" },
  { code: "soot_corner", label: "peeking round a corner", sha: "76e06e0a01308b7aeff44363e362e2903224552b51c52ee4fb1ed2b02b0d8361", earlier: [], src: "/emoji/soot/corner.png" },
  { code: "soot_hide", label: "hiding", sha: "309986fa60eead37b554164a3e0ddc7a31c4cfcbdfa24dab71cd0f0d933d178d", earlier: [], src: "/emoji/soot/hide.png" },
  { code: "soot_lol", label: "laughing", sha: "6174a353ea2a56acddd23cc027bce71d1827db4376457d7a7fd86bf79ff829bf", earlier: [], src: "/emoji/soot/lol.png", motion: "/emoji/soot/motion/lol.webp" },
  { code: "soot_love", label: "heart eyes", sha: "4b277eda6620054be554a65add6d5f8475ee89a1705cec5178fc9cd4a6398447", earlier: [], src: "/emoji/soot/love.png", motion: "/emoji/soot/motion/love.webp" },
  { code: "soot_shook", label: "shocked", sha: "daec76a738bf22b1e9bfe8eabe44a49a9161c84a35adc8c517a706147322c910", earlier: [], src: "/emoji/soot/shook.png" },
  { code: "soot_cry", label: "crying", sha: "eeec68eb6b1bd4d493e7942aea380baf88c5dc01ea4e7b9b4fb94be61218c60d", earlier: [], src: "/emoji/soot/cry.png" },
  { code: "soot_mad", label: "mad", sha: "a37ddc245bf9458338a3733659a4df31655750ec893e5efe318100140b699553", earlier: [], src: "/emoji/soot/mad.png" },
  { code: "soot_bruh", label: "no words", sha: "0ed995442069166a33c0e27611a01f4e754d8db8d18f64d7829f221aeffe2220", earlier: [], src: "/emoji/soot/bruh.png" },
  { code: "soot_dead", label: "dead", sha: "d5b9f6c9b04db03fb711ad94d129f0a83ad97ef0a1bba360690e77090a00a57e", earlier: [], src: "/emoji/soot/dead.png" },
  { code: "soot_melt", label: "melting", sha: "ecd3a7181b5f33c2e5e67d06321aa22b541ecfa6dc17e8b485edc439a467d18d", earlier: [], src: "/emoji/soot/melt.png" },
  { code: "soot_sleep", label: "asleep", sha: "350015a9f90be860bf1c553aed5482dd15323ce096e7c9285ba362b8a4486d2d", earlier: [], src: "/emoji/soot/sleep.png", motion: "/emoji/soot/motion/sleep.webp" },
  { code: "soot_box", label: "in a box", sha: "485a280d2f1d60033f4320c05f694b61fbe383a23f24e0944d85165a3c874e1c", earlier: [], src: "/emoji/soot/box.png" },
  { code: "soot_gone", label: "gone", sha: "8178813af59174bd00ee5e20a2d9746abf10e4eee056d8c94162dddfcb7b2534", earlier: [], src: "/emoji/soot/gone.png" },
  { code: "soot_zap", label: "zapped", sha: "15f6b3ca2f2157971f3076eff64da5ae09a58a69b122dd95680e1c053b25898a", earlier: [], src: "/emoji/soot/zap.png", motion: "/emoji/soot/motion/zap.webp" },
  { code: "soot_headphones", label: "headphones on", sha: "10a4e91b9a93078a360083f46b05d96326e97a60430de272587c040b098d560a", earlier: [], src: "/emoji/soot/headphones.png", motion: "/emoji/soot/motion/headphones.webp" },
  { code: "soot_vinyl", label: "behind a record", sha: "cd02599f7e7b3ccd9c30bd55b45a50951d11c9c60d5cf574439d689da51e9c66", earlier: [], src: "/emoji/soot/vinyl.png" },
  { code: "soot_horns", label: "rock horns", sha: "132744b45f9898f5875c3d61a5b470a54af5a5dc9f7ea6aa1149dcf1a96fe978", earlier: [], src: "/emoji/soot/horns.png" },
  { code: "soot_burn", label: "fire", sha: "faf900c298e51a236b283788d8ce3635f396cfe05d848a444deeab654a2726dd", earlier: [], src: "/emoji/soot/burn.png", motion: "/emoji/soot/motion/burn.webp" },
  { code: "soot_heart", label: "black heart", sha: "d207ade329391a9232c1eaf948232f7c5ef9e5a0b4b9aedef5dbdf3b797ba2e8", earlier: [], src: "/emoji/soot/heart.png", motion: "/emoji/soot/motion/heart.webp" },
  { code: "soot_paw", label: "paw up", sha: "a2cb43e349589621b6bf2cb839c452bf7f700c843cb19ba8843720cfc928a755", earlier: [], src: "/emoji/soot/paw.png", motion: "/emoji/soot/motion/paw.webp" },
  { code: "soot_ostrich", label: "ostrich", sha: "5f347bd6f27abcc5cf47ea0b25b4e854f2af1e8c29617f6c947f8de7564860cd", earlier: [], src: "/emoji/soot/ostrich.png", motion: "/emoji/soot/motion/ostrich.webp" },
  { code: "soot_ostrich_side_eye", label: "ostrich side eye", sha: "6a393c828c136b02aca0858d1fddf2221a79ce9b9d7100198f668dd29c69f725", earlier: [], src: "/emoji/soot/ostrich_side_eye.png" },
  { code: "soot_ostrich_run", label: "ostrich running", sha: "c4bb55199a35ba2368d5f8273830b8694057df74a15da985ee00fc9e326088b4", earlier: [], src: "/emoji/soot/ostrich_run.png", motion: "/emoji/soot/motion/ostrich_run.webp" },
  { code: "soot_ostrich_hide", label: "head in the sand", sha: "b81c0cec2a25e86874ea669f54c1f9f0f751c28c4789a528bec87a3b96271682", earlier: [], src: "/emoji/soot/ostrich_hide.png" },
  { code: "soot_ostrich_zap", label: "zapped ostrich", sha: "ab6929b30af5c34e57f1be13c10e31ae042f3e1780a55196548e69188e8aade6", earlier: [], src: "/emoji/soot/ostrich_zap.png" },
  { code: "soot_ostrich_egg", label: "ostrich in an egg", sha: "17b641969723310ef47bc02ecc162c8e63d7a17c17d152b4f982f578d2d71f28", earlier: [], src: "/emoji/soot/ostrich_egg.png", motion: "/emoji/soot/motion/ostrich_egg.webp" },
];
