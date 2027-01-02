import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { resetRetainedStateForTests } from "@/hooks/useRetainedState";
import { guess } from "../eldDetector";
import { TranslateLine } from "../TranslateLine";
import { TranslationSection } from "../TranslationSection";
import { createTranslator, type Translator } from "../translator";
import { TranslationError, type TranslationEngine } from "../types";

vi.mock("../engine/bergamot", () => ({ bergamot: {} }));

const SPANISH = "Buenos días a todos, hoy vamos a hablar de música y de libertad";
const GERMAN = "Guten Morgen zusammen, heute reden wir über Musik und Freiheit";

/** An engine with no files: what it does is set by each test. */
function fakeEngine(over: Partial<TranslationEngine> = {}) {
  const installed = new Set<string>();
  const locales = ["en-US"];
  return {
    installed,
    locales,
    info: vi.fn(async () => ({ locales, host: "models.example" })),
    missing: vi.fn((from: string) => (["es", "de"].includes(from) ? (installed.has(from) ? 0 : 17_000_000) : null)),
    download: vi.fn(async (from: string) => void installed.add(from)),
    translate: vi.fn(async (texts: string[]) => texts.map(() => "Good morning, in English")),
    packs: () => [...installed].map((from) => ({ id: `${from}>en`, from, to: "en", bytes: 17_000_000 })),
    remove: vi.fn(async (id: string) => void installed.delete(id.split(">")[0])),
    ...over,
  };
}

let translator: Translator;
const use = (engine: ReturnType<typeof fakeEngine>, runsHere = true) => {
  translator = createTranslator(engine, async () => ({ guess }), () => runsHere);
  return engine;
};

function Post({ id = "one", content }: { id?: string; content: string }) {
  const [shown, setShown] = useState<{ text: string; lang?: string } | null>(null);
  return (
    <article>
      <p lang={shown?.lang}>{shown?.text ?? content}</p>
      <TranslateLine id={id} content={content} onShow={setShown} translator={translator} />
    </article>
  );
}

const click = async (name: string | RegExp) => fireEvent.click(await screen.findByRole("button", { name }));
const online = (value: boolean) => vi.spyOn(navigator, "onLine", "get").mockReturnValue(value);

beforeEach(() => {
  localStorage.clear();
  resetRetainedStateForTests();
});
afterEach(() => vi.restoreAllMocks());

describe("where there is no line", () => {
  const nothing = async (content: string) => {
    const { container } = render(<Post content={content} />);
    await translator.prepare();
    await waitFor(() => expect(translator.getState()).toBeDefined());
    expect(container.querySelector("button, [role=status]")).toBeNull();
  };

  it("a post in the reader's language", async () => {
    use(fakeEngine());
    await nothing("Good morning everyone, today we are going to talk about music and freedom");
  });
  it("one in another of their system languages", async () => {
    use(fakeEngine()).locales.push("es-MX");
    await nothing(SPANISH);
  });
  it("a language the engine can't do", async () => {
    use(fakeEngine());
    await nothing("Bom dia pessoal, hoje à noite vamos tocar em Lisboa e amanhã no Porto");
  });
  it("a computer the engine can't run on", async () => {
    const engine = use(fakeEngine(), false);
    await nothing(SPANISH);
    expect(engine.info).not.toHaveBeenCalled();
  });
  it("an engine that can't be asked", async () => {
    use(fakeEngine({ info: async () => Promise.reject(new Error("no")) }));
    await nothing(SPANISH);
  });
  it("the offer turned off in the settings", async () => {
    localStorage.setItem("thewired_app_settings", JSON.stringify({ offerTranslation: false }));
    const engine = use(fakeEngine());
    await nothing(SPANISH);
    expect(engine.translate).not.toHaveBeenCalled();
  });
});

describe("translating a post", () => {
  it("asks before the download, then translates, and puts the original back", async () => {
    const engine = use(fakeEngine());
    render(<Post content={SPANISH} />);
    await click("Translate from Spanish");
    expect(screen.getByRole("status")).toHaveTextContent("downloaded once, from models.example");
    expect(engine.download).not.toHaveBeenCalled();

    await click("Download 17 MB");
    expect(await screen.findByText("Good morning, in English")).toHaveAttribute("lang", "en");
    expect(screen.queryByText(SPANISH)).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Translated from Spanish");

    await click("Show original");
    expect(screen.getByText(SPANISH)).not.toHaveAttribute("lang");
    await click("Translate from Spanish");
    expect(screen.getByText("Good morning, in English")).toBeInTheDocument();
    expect(engine.translate).toHaveBeenCalledTimes(1);
  });

  it("downloads nothing when the answer is not now", async () => {
    const engine = use(fakeEngine());
    render(<Post content={SPANISH} />);
    await click("Translate from Spanish");
    await click("Not now");
    expect(screen.getByRole("button", { name: "Translate from Spanish" })).toBeInTheDocument();
    expect(engine.download).not.toHaveBeenCalled();
  });

  it("needs no network once the language is here", async () => {
    online(false);
    const engine = use(fakeEngine());
    engine.installed.add("es");
    render(<Post content={SPANISH} />);
    await click("Translate from Spanish");
    expect(await screen.findByText("Good morning, in English")).toBeInTheDocument();
  });

  it("shows how far the download is, to every post that waits for it, and runs it once", async () => {
    let finish = () => {};
    const engine = use(
      fakeEngine({
        download: vi.fn(async (from, _to, onProgress) => {
          onProgress(8_500_000);
          await new Promise<void>((resolve) => (finish = resolve));
          engine.installed.add(from);
        }),
      }),
    );
    render(
      <>
        <Post id="one" content={SPANISH} />
        <Post id="two" content={`${SPANISH} también`} />
      </>,
    );
    const [first] = await screen.findAllByRole("button", { name: "Translate from Spanish" });
    fireEvent.click(first);
    await click("Download 17 MB");
    await click("Translate from Spanish");
    const bars = await screen.findAllByRole("progressbar");
    expect(bars.map((bar) => bar.getAttribute("aria-valuenow"))).toEqual(["50", "50"]);
    finish();
    expect(await screen.findAllByText("Good morning, in English")).toHaveLength(2);
    expect(engine.download).toHaveBeenCalledTimes(1);
  });

  it("can be cancelled", async () => {
    use(
      fakeEngine({
        download: (_from, _to, _progress, signal) =>
          new Promise((_, reject) => signal.addEventListener("abort", () => reject(new TranslationError("cancelled")))),
      }),
    );
    render(<Post content={SPANISH} />);
    await click("Translate from Spanish");
    await click("Download 17 MB");
    await click("Cancel");
    expect(await screen.findByRole("button", { name: "Translate from Spanish" })).toBeInTheDocument();
    await waitFor(() => expect(translator.getState().downloads).toEqual({}));
    expect(translator.getState().problems).toEqual({});
  });

  it("is still translated when the post scrolls back", async () => {
    use(fakeEngine()).installed.add("es");
    const { unmount } = render(<Post content={SPANISH} />);
    await click("Translate from Spanish");
    await screen.findByText("Good morning, in English");
    unmount();
    render(<Post content={SPANISH} />);
    // With the first paint: the original is not seen in between.
    expect(screen.getByText("Good morning, in English")).toBeInTheDocument();
  });

  it("shows the original when the offer is turned off meanwhile", async () => {
    use(fakeEngine()).installed.add("es");
    render(<Post content={SPANISH} />);
    await click("Translate from Spanish");
    await screen.findByText("Good morning, in English");
    const { saveSettings, loadSettings } = await import("@/features/settings/appSettingsStore");
    saveSettings({ ...loadSettings(), offerTranslation: false });
    expect(await screen.findByText(SPANISH)).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("what goes wrong is said", () => {
  it("offline, before anything is asked of the network", async () => {
    const net = online(false);
    const engine = use(fakeEngine());
    render(<Post content={SPANISH} />);
    await click("Translate from Spanish");
    await click("Download 17 MB");
    expect(await screen.findByText(/You're offline/)).toBeInTheDocument();
    expect(engine.download).not.toHaveBeenCalled();
    net.mockReturnValue(true);
    await click("Try again");
    expect(await screen.findByText("Good morning, in English")).toBeInTheDocument();
  });

  it.each([
    ["download", /didn't finish/],
    ["checksum", /was damaged/],
    ["disk", /enough free space/],
  ] as const)("a download that failed: %s", async (problem, words) => {
    const engine = use(fakeEngine());
    vi.mocked(engine.download).mockRejectedValueOnce(new TranslationError(problem));
    render(<Post content={SPANISH} />);
    await click("Translate from Spanish");
    await click("Download 17 MB");
    expect(await screen.findByText(words)).toBeInTheDocument();
    expect(screen.getByText(SPANISH)).toBeInTheDocument();
    await click("Try again");
    expect(await screen.findByText("Good morning, in English")).toBeInTheDocument();
  });

  it("an engine that does not run here, and then no other post offers it", async () => {
    use(fakeEngine({ download: async () => Promise.reject(new TranslationError("unsupported")) }));
    render(
      <>
        <Post id="one" content={SPANISH} />
        <Post id="two" content={GERMAN} />
      </>,
    );
    await click("Translate from Spanish");
    await click("Download 17 MB");
    expect(await screen.findByText(/doesn't run on this computer/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Translate from German" })).toBeNull();
  });

  it("a translation that failed, which can be tried again", async () => {
    const engine = use(fakeEngine());
    engine.installed.add("es");
    vi.mocked(engine.translate).mockRejectedValueOnce(new Error("abort"));
    render(<Post content={SPANISH} />);
    await click("Translate from Spanish");
    expect(await screen.findByText(/couldn't be translated/)).toBeInTheDocument();
    await click("Try again");
    expect(await screen.findByText("Good morning, in English")).toBeInTheDocument();
  });
});

describe("the downloaded languages in the settings", () => {
  it("are listed and can be removed", async () => {
    const engine = use(fakeEngine());
    engine.installed.add("es");
    render(<TranslationSection translator={translator} />);
    expect(await screen.findByText("Spanish to English")).toBeInTheDocument();
    await click("Remove Spanish to English");
    await waitFor(() => expect(screen.queryByText("Spanish to English")).toBeNull());
    expect(engine.remove).toHaveBeenCalledWith("es>en");
  });
});
