import { describe, expect, it } from "vitest";
import { detectLanguage } from "../detect";
import { guess } from "../eldDetector";
import { wordsOf } from "../keep";

const detect = (post: string, readers = ["en"]) => detectLanguage(wordsOf(post), readers, guess);

describe("telling the language of a post", () => {
  it.each([
    ["es", "Buenos días a todos, hoy vamos a hablar de música y de libertad"],
    ["de", "Guten Morgen zusammen, heute reden wir über Musik und Freiheit"],
    ["pt", "Bom dia pessoal, hoje vamos tocar às nove da noite em Lisboa"],
    ["ru", "Доброе утро, сегодня поговорим о музыке и свободе"],
    ["fa", "صبح بخیر دوستان، امروز درباره موسیقی و آزادی صحبت می‌کنیم"],
    ["tr", "Günaydın arkadaşlar, bugün müzik ve özgürlük hakkında konuşacağız"],
    ["ja", "おはようございます"],
    ["ja", "今日はBitcoinの話をします"],
    ["ko", "안녕하세요 여러분"],
    ["th", "สวัสดีตอนเช้าทุกคน"],
    ["zh-Hans", "大家早上好，今天我们来谈谈音乐"],
    ["zh-Hant", "大家早安，今天我們來談談音樂"],
    ["id", "Selamat pagi semuanya, hari ini kita akan berbicara tentang musik"],
  ])("finds %s", (language, post) => expect(detect(post)).toBe(language));

  // What people write on Nostr that a detector likes to take for something else.
  it.each([
    "gm", "GM nostr ☕️", "PV everyone", "lfg 🚀🚀", "wen moon ser", "no u", "idk man seems sus",
    "The relay is down again smh", "ngl that slaps", "Happy Friday plebs", "GM おはよう everyone, good morning",
    "Pura vida from Costa Rica, what a beautiful place", "Stack sats and stay humble", "Studio session w/ the boys",
    "https://example.com/una/pagina/muy/larga/en/espanol #buenosdias", "🌞🌞🌞", "", "12345 67890",
    "nostr:npub180cvv07tjdrrgpa0j7j7tmnyl2yr6yr7l8j4s3evf6u64th6gkwsyjh6w6 :pepe: `const maximo = numero`",
  ])("makes no offer for %j", (post) => expect([null, "en"]).toContain(detect(post)));

  it("wants more text where the reader's own language is close", () => {
    const short = "Bom dia, hoje vamos tocar em Lisboa";
    expect(detect(short)).toBe("pt");
    expect(detect(short, ["es"])).toBeNull();
    expect(detect("Bom dia pessoal, hoje à noite vamos tocar em Lisboa e amanhã no Porto, apareçam", ["es"])).toBe("pt");
  });

  it("does not take a short Japanese line for Chinese where Japanese is read", () => {
    expect(detect("本日休業致します。".replace(/[ぁ-ん]/g, ""), ["ja"])).toBeNull();
  });
});
