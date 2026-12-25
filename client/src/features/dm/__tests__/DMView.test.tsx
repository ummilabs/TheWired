/**
 * Which conversation the DM view shows. The address and the store both say, and
 * either can change first: a link, a click, Back, or a room that gets another id
 * while it is open (docs/DM_WIRE_CONTRACT.md §4, rule 8).
 */
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen } from "@testing-library/react";
import { Route, Routes, useLocation, useNavigate, useNavigationType } from "react-router-dom";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { resetNavigationHistory, useNavigationHistory } from "@/hooks/useNavigationHistory";
import { addDMMessage, deleteDMConversation, dmSlice, moveDMs, setActiveConversation, type DMMessage } from "@/store/slices/dmSlice";

vi.mock("../DMConversation", () => ({
  DMConversation: ({ partnerPubkey, onBack }: { partnerPubkey: string; onBack: () => void }) => (
    <button onClick={onBack}>{partnerPubkey}</button>
  ),
}));
vi.mock("../NewDMModal", () => ({ NewDMModal: () => null }));
vi.mock("@/features/ai/context/DMAIConsentDialog", () => ({ DMAIConsentDialog: () => null }));

import { DMView } from "../DMView";

const ME = "a".repeat(64);
const LUNA = "b".repeat(64);
const MARCUS = "c".repeat(64);
const ZARA = "d".repeat(64);
const GROUP = [ME, MARCUS, ZARA].join(",");

let go: ReturnType<typeof useNavigate>;
let history: ReturnType<typeof useNavigationHistory>;
let at: { path: string; how: string }[];
function Address() {
  go = useNavigate();
  history = useNavigationHistory();
  const { pathname } = useLocation();
  const how = useNavigationType();
  const last = at[at.length - 1];
  if (last?.path !== pathname) at.push({ path: pathname, how });
  return null;
}
beforeEach(() => {
  vi.useFakeTimers();
  resetNavigationHistory();
  at = [];
});
afterEach(() => vi.useRealTimers());
/** The app's own Back and Forward know what has been on screen for a moment. */
const lookAtIt = () => act(() => void vi.advanceTimersByTime(1000));

const said = (senderPubkey: string, n: number): DMMessage => ({ id: `w${n}`, wrapId: `w${n}`, senderPubkey, content: `${n}`, createdAt: n });

function open(route: string, strict = false) {
  const base = createTestStore().getState();
  const store = createTestStore({ ...base, identity: { ...base.identity, pubkey: ME }, dm: { ...dmSlice.getInitialState(), myPubkey: ME } });
  // A room whose id will turn out to be luna's key, and a chat with marcus.
  store.dispatch(addDMMessage({ partnerPubkey: LUNA, myPubkey: ME, message: said(ZARA, 1), room: { names: [MARCUS, ZARA] } }));
  store.dispatch(addDMMessage({ partnerPubkey: MARCUS, myPubkey: ME, message: said(MARCUS, 2) }));
  const ui = (
    <>
      <Address />
      <Routes>
        <Route path="/dm" element={<DMView />} />
        <Route path="/dm/:pubkey" element={<DMView />} />
        <Route path="/" element={<p>elsewhere</p>} />
      </Routes>
    </>
  );
  renderWithProviders(strict ? <StrictMode>{ui}</StrictMode> : ui, { store, route });
  const active = () => store.getState().dm.activeConversation;
  /** The room goes on under the key of its people. */
  const moves = () => act(() => void store.dispatch(moveDMs({ from: LUNA, to: GROUP, messages: [said(ZARA, 1)], people: [MARCUS, ZARA] })));
  /** What a click on a conversation in the sidebar does. */
  const pick = (id: string) =>
    act(() => {
      store.dispatch(setActiveConversation(id));
      go(`/dm/${id}`);
    });
  const shows = (id: string | null) => {
    if (id) expect(screen.getByRole("button").textContent).toBe(id);
    else expect(screen.getByRole("heading").textContent).toBe("Direct Messages");
    expect(active()).toBe(id);
  };
  return { store, active, moves, pick, shows };
}

describe.each([["", false], [" (effects run twice)", true]])("the DM view%s", (_mode, strict) => {
  it("opens what its address names", () => {
    const { shows } = open(`/dm/${MARCUS}`, strict);
    shows(MARCUS);
  });

  it("follows a click in the sidebar, and Back", () => {
    const { shows, pick } = open("/dm", strict);
    shows(null);
    pick(MARCUS);
    shows(MARCUS);
    pick(LUNA);
    shows(LUNA);
    act(() => go(-1));
    shows(MARCUS);
    act(() => go(1));
    shows(LUNA);
  });

  it("closes a conversation with the arrow in its header", () => {
    const { shows } = open(`/dm/${MARCUS}`, strict);
    fireEvent.click(screen.getByRole("button"));
    expect(at[at.length - 1].path).toBe("/dm");
    shows(null);
  });

  it("goes on showing a room that gets another id, and its address follows", () => {
    const { shows, moves } = open(`/dm/${LUNA}`, strict);
    shows(LUNA);
    moves();
    shows(GROUP);
    // In place: Back does not lead to the old id.
    expect(at.slice(-1)).toEqual([{ path: `/dm/${GROUP}`, how: "REPLACE" }]);
  });

  it("then opens the person whose id it is, when I click on them", () => {
    const { shows, moves, pick } = open(`/dm/${LUNA}`, strict);
    moves();
    pick(LUNA);
    shows(LUNA);
    act(() => go(-1));
    shows(GROUP);
  });

  it("stays with a person when messages of theirs go to a room", () => {
    const { store, shows } = open(`/dm/${MARCUS}`, strict);
    act(() => void store.dispatch(moveDMs({ from: MARCUS, to: LUNA, messages: [said(MARCUS, 2)] })));
    shows(MARCUS);
  });

  it.each([["a chat", MARCUS], ["a room", LUNA]])("closes %s that is deleted", (_what, id) => {
    const { store, shows } = open(`/dm/${id}`, strict);
    act(() => void store.dispatch(deleteDMConversation(id)));
    shows(null);
    expect(at.slice(-1)).toEqual([{ path: "/dm", how: "REPLACE" }]);
  });

  it("goes along with the app's Back and Forward, to conversations and other pages", () => {
    const { shows, pick, moves } = open("/", strict);
    lookAtIt();
    pick(LUNA);
    lookAtIt();
    pick(MARCUS);
    lookAtIt();
    act(() => void history.goBack());
    shows(LUNA);
    lookAtIt();
    act(() => void history.goBack());
    expect(screen.getByText("elsewhere")).toBeTruthy();
    expect(at[at.length - 1].path).toBe("/");
    lookAtIt();
    act(() => history.goForward());
    shows(LUNA);
    lookAtIt();
    moves();
    shows(GROUP);
    lookAtIt();
    act(() => void history.goBack());
    act(() => void history.goBack());
    expect(screen.getByText("elsewhere")).toBeTruthy();
  });

  it("keeps the conversation when Messages is clicked", () => {
    const { shows } = open(`/dm/${MARCUS}`, strict);
    act(() => go("/dm"));
    shows(MARCUS);
  });

  it("leaves nothing open when it goes away", () => {
    const { active } = open(`/dm/${MARCUS}`, strict);
    act(() => go("/"));
    expect(screen.getByText("elsewhere")).toBeTruthy();
    expect(active()).toBeNull();
  });
});
