import { useEffect, useMemo, useRef, useState } from "react";
import {
  Dandi,
  Config,
  Role,
  ROLE_LABEL,
  Session,
  clearSession,
  explainError,
  explorerAddr,
  explorerTx,
  hex,
  loadConfig,
  newSession,
  restoreSession,
  saveSession,
  sha256,
  PROGRAM_ID,
} from "./chain";

type LogKind = "ok" | "blocked" | "fail" | "info";
interface LogItem {
  t: string;
  kind: LogKind;
  role?: Role;
  title: string;
  detail?: string;
  sigs?: string[];
}

const FACE = 1000;
const DISCOUNT_BPS = 300;
const fmt = (n: number) => n.toLocaleString("ko-KR", { maximumFractionDigits: 2 });

interface Step {
  id: string;
  role: Role | "system";
  title: string;
  desc: string;
  run: (d: Dandi, ctx: Ctx) => Promise<{ sigs?: string[]; detail?: string }>;
  attack?: { label: string; run: (d: Dandi, ctx: Ctx) => Promise<unknown> }[];
}
interface Ctx {
  docFor: (key: string) => Promise<{ name: string; hash: Uint8Array }>;
}

const STEPS: Step[] = [
  {
    id: "po",
    role: "supplier",
    title: "발주 등록",
    desc: `조선소에 밸브를 납품하는 발주(액면 ${fmt(FACE)} dUSDC, 할인율 3%)를 등록합니다. 마일스톤: 제작 완료 30% · 선급 검사 40% · 선적 30%`,
    run: async (d) => ({ sigs: await d.createPo(FACE, DISCOUNT_BPS) }),
    attack: [
      {
        label: "증빙 전에 투자 받기",
        run: async (d) => {
          await d.openNoteAccount("investor");
          return d.subscribe("investor", 10);
        },
      },
    ],
  },
  {
    id: "m0",
    role: "classSociety",
    title: "① 제작 완료 증빙",
    desc: "선급 검사관이 제작 완료 보고서의 SHA-256 해시에 서명합니다. 액면의 30%까지 발행 한도가 열립니다.",
    run: async (d, c) => {
      const doc = await c.docFor("제작완료보고서");
      return { sigs: [await d.attest("classSociety", 0, doc.hash)], detail: `${doc.name} · ${hex(doc.hash).slice(0, 16)}…` };
    },
    attack: [
      { label: "외부인이 위조 증빙", run: async (d, c) => d.attest("stranger", 0, (await c.docFor("위조")).hash) },
      { label: "포워더가 검사 증빙 대리 서명", run: async (d, c) => d.attest("forwarder", 1, (await c.docFor("대리")).hash) },
    ],
  },
  {
    id: "m1",
    role: "classSociety",
    title: "② 선급 검사 합격 증빙",
    desc: "선급 검사 성적서 해시에 서명합니다. 누적 70%까지 발행 가능해집니다.",
    run: async (d, c) => {
      const doc = await c.docFor("선급검사성적서");
      return { sigs: [await d.attest("classSociety", 1, doc.hash)], detail: `${doc.name} · ${hex(doc.hash).slice(0, 16)}…` };
    },
    attack: [{ label: "같은 마일스톤 중복 증빙", run: async (d, c) => d.attest("classSociety", 0, (await c.docFor("중복")).hash) }],
  },
  {
    id: "kyc",
    role: "investor",
    title: "투자자 KYC 승인",
    desc: "투자자가 채권 계좌를 엽니다(기본 동결). 발행사(증권사)가 KYC 확인 후 계좌 동결을 풉니다.",
    run: async (d) => {
      const s1 = await d.openNoteAccount("investor");
      const s2 = await d.requestKyc("investor");
      return { sigs: [s1, s2].filter(Boolean) as string[] };
    },
    attack: [
      {
        label: "KYC 없는 외부인이 청약",
        run: async (d) => {
          await d.openNoteAccount("stranger");
          return d.subscribe("stranger", 50);
        },
      },
    ],
  },
  {
    id: "sub1",
    role: "investor",
    title: "청약 600 dUSDC",
    desc: "투자자가 액면 600을 3% 할인가(582 dUSDC)에 매수합니다. 대금은 공급사로 바로 들어갑니다.",
    run: async (d) => ({ sigs: [await d.subscribe("investor", 600)] }),
    attack: [
      { label: "한도(70%) 넘게 청약", run: async (d) => d.subscribe("investor", 150) },
      {
        label: "채권을 KYC 없는 지갑으로 이전",
        run: async (d) => {
          await d.openNoteAccount("stranger");
          return d.transferNotes("investor", "stranger", 10);
        },
      },
    ],
  },
  {
    id: "m2",
    role: "forwarder",
    title: "③ 선적 완료 (B/L) 증빙",
    desc: "포워더가 선하증권(B/L) 해시에 서명합니다. 100%가 열려 나머지 400도 발행할 수 있습니다.",
    run: async (d, c) => {
      const doc = await c.docFor("선하증권BL");
      const s1 = await d.attest("forwarder", 2, doc.hash);
      const s2 = await d.subscribe("investor", 400);
      return { sigs: [s1, s2], detail: `${doc.name} 증빙 후 투자자 추가 청약 400` };
    },
  },
  {
    id: "repay",
    role: "buyer",
    title: "발주처 상환",
    desc: `조선소가 인도 후 대금 ${fmt(FACE)} dUSDC를 PO 금고에 상환합니다.`,
    run: async (d) => ({ sigs: [await d.repay(FACE)] }),
    attack: [{ label: "상환 전에 환매 요청", run: async (d) => d.redeem("investor", 100) }],
  },
  {
    id: "redeem",
    role: "investor",
    title: "투자자 환매",
    desc: `투자자가 채권 ${fmt(FACE)}을 소각하고 ${fmt(FACE)} dUSDC를 받습니다. (매수가 970 → 수익 30)`,
    run: async (d) => ({ sigs: [await d.redeem("investor", FACE)] }),
  },
];

export default function App() {
  const [cfg, setCfg] = useState<Config | null>(null);
  const [cfgErr, setCfgErr] = useState("");
  const [session, setSession] = useState<Session | null>(() => restoreSession());
  const [funded, setFunded] = useState<boolean>(() => !!restoreSession());
  const [done, setDone] = useState<Record<string, boolean>>(() => {
    try {
      return JSON.parse(sessionStorage.getItem("dandi-done") || "{}");
    } catch {
      return {};
    }
  });
  const [busy, setBusy] = useState<string>("");
  const [log, setLog] = useState<LogItem[]>([]);
  const [po, setPo] = useState<any>(null);
  const [bal, setBal] = useState<Record<string, number>>({});
  const files = useRef<Record<string, File | undefined>>({});

  useEffect(() => {
    loadConfig().then(setCfg).catch((e) => setCfgErr(String(e.message || e)));
  }, []);

  const d = useMemo(() => (cfg && session ? new Dandi(cfg, session) : null), [cfg, session]);

  useEffect(() => {
    try {
      sessionStorage.setItem("dandi-done", JSON.stringify(done));
    } catch {
      /* ignore */
    }
  }, [done]);

  async function refresh(dd = d) {
    if (!dd) return;
    setPo(await dd.fetchPo());
    const roles: Role[] = ["supplier", "buyer", "investor", "stranger"];
    const usdc = await Promise.all(roles.map((r) => dd.usdcBalance(r)));
    const notes = await Promise.all(["investor", "stranger"].map((r) => dd.noteBalance(r as Role)));
    setBal({
      supplier: usdc[0],
      buyer: usdc[1],
      investor: usdc[2],
      stranger: usdc[3],
      investorNote: notes[0],
      strangerNote: notes[1],
    });
  }

  useEffect(() => {
    if (d && funded) refresh(d);
  }, [d, funded]);

  const push = (item: Omit<LogItem, "t">) =>
    setLog((l) => [{ ...item, t: new Date().toLocaleTimeString("ko-KR") }, ...l]);

  const ctx: Ctx = {
    docFor: async (key) => {
      const f = files.current[key];
      if (f) return { name: f.name, hash: await sha256(await f.arrayBuffer()) };
      const name = `${key}_PO-${session?.poId ?? ""}.pdf (샘플)`;
      return { name, hash: await sha256(`${name}|${Date.now()}`) };
    },
  };

  async function start() {
    if (!cfg) return;
    const s = newSession();
    clearSession();
    setSession(s);
    setDone({});
    setLog([]);
    setPo(null);
    setBusy("start");
    try {
      const dd = new Dandi(cfg, s);
      const sig = await dd.fund();
      saveSession(s);
      setFunded(true);
      push({ kind: "ok", title: "데모 지갑 6개 생성 · devnet SOL과 테스트 달러(dUSDC) 지급", sigs: [sig] });
      await refresh(dd);
    } catch (e: any) {
      push({ kind: "fail", title: "지급 실패", detail: String(e.message || e) });
    } finally {
      setBusy("");
    }
  }

  async function runStep(st: Step) {
    if (!d) return;
    setBusy(st.id);
    try {
      const r = await st.run(d, ctx);
      saveSession(d.s);
      setDone((x) => ({ ...x, [st.id]: true }));
      push({ kind: "ok", role: st.role === "system" ? undefined : st.role, title: st.title, detail: r.detail, sigs: r.sigs });
    } catch (e: any) {
      const x = explainError(e);
      push({ kind: "fail", role: st.role === "system" ? undefined : st.role, title: `${st.title} 실패`, detail: `${x.code}: ${x.message}` });
    } finally {
      setBusy("");
      refresh();
    }
  }

  async function runAttack(st: Step, a: { label: string; run: (d: Dandi, c: Ctx) => Promise<unknown> }) {
    if (!d) return;
    setBusy(st.id + a.label);
    try {
      const r = await a.run(d, ctx);
      push({ kind: "fail", title: `⚠ 공격이 통과됨: ${a.label}`, sigs: typeof r === "string" ? [r] : undefined });
    } catch (e: any) {
      const x = explainError(e);
      push({ kind: "blocked", title: `차단됨 — ${a.label}`, detail: `${x.code}: ${x.message}` });
    } finally {
      setBusy("");
      refresh();
    }
  }

  const nextIdx = STEPS.findIndex((s) => !done[s.id]);
  const attestedPct = po ? po.attestedBps / 100 : 0;
  const mintedPct = po ? (po.minted.toNumber() / po.faceValue.toNumber()) * 100 : 0;
  const repaidPct = po ? (po.repaid.toNumber() / po.faceValue.toNumber()) * 100 : 0;

  return (
    <div className="page">
      <header className="hero">
        <div className="brand">
          <span className="logo">단디</span>
          <span className="en">Dandi</span>
          <span className="badge">Solana devnet</span>
        </div>
        <h1>증빙된 만큼만 발행한다.</h1>
        <p className="lead">
          부산 조선기자재·수출 중소기업의 매출채권을 <b>선급 검사·선적(B/L) 증빙이 온체인에 서명된 만큼만</b> 토큰증권으로
          발행합니다. 우리는 이것을 <b>Proof of Weld</b>라 부릅니다.
        </p>
        <div className="links">
          <a href={explorerAddr(PROGRAM_ID.toBase58())} target="_blank" rel="noreferrer">
            프로그램 {PROGRAM_ID.toBase58().slice(0, 6)}… ↗
          </a>
          <a href="https://github.com/icebrain78/dandi" target="_blank" rel="noreferrer">
            GitHub ↗
          </a>
          <span className="muted">Busan Blockchain Hackathon 2026 · Busan RWA</span>
        </div>
      </header>

      {cfgErr && <div className="alert">설정 오류: {cfgErr}</div>}

      <main className="grid">
        <section className="steps">
          <div className="card start">
            <div>
              <h2>시연 시작</h2>
              <p className="muted">
                지갑 설치 없이 바로 체험합니다. 6개 역할의 임시 지갑이 브라우저에 만들어지고, devnet SOL과 테스트 달러(dUSDC)가
                지급됩니다. 모든 거래는 Solana Explorer에서 확인할 수 있습니다.
              </p>
            </div>
            <button className="primary" disabled={!cfg || !!busy} onClick={start}>
              {busy === "start" ? "지갑 준비 중…" : funded ? "새로 시작" : "데모 시작"}
            </button>
          </div>

          {STEPS.map((st, i) => {
            const isDone = !!done[st.id];
            const isNext = funded && i === nextIdx;
            const locked = !funded || (i > nextIdx && nextIdx !== -1);
            return (
              <div key={st.id} className={`card step ${isDone ? "done" : ""} ${isNext ? "next" : ""} ${locked ? "locked" : ""}`}>
                <div className="stephead">
                  <span className="num">{i + 1}</span>
                  <span className={`role role-${st.role}`}>{st.role === "system" ? "시스템" : ROLE_LABEL[st.role]}</span>
                  {isDone && <span className="check">완료</span>}
                </div>
                <h3>{st.title}</h3>
                <p>{st.desc}</p>
                {(st.id === "m0" || st.id === "m1" || st.id === "m2") && (
                  <label className="file">
                    증빙 파일(선택, 해시만 기록됨):{" "}
                    <input
                      type="file"
                      onChange={(e) => {
                        const key = st.id === "m0" ? "제작완료보고서" : st.id === "m1" ? "선급검사성적서" : "선하증권BL";
                        files.current[key] = e.target.files?.[0];
                      }}
                    />
                  </label>
                )}
                <div className="actions">
                  <button className="primary" disabled={locked || isDone || !!busy} onClick={() => runStep(st)}>
                    {busy === st.id ? "처리 중…" : st.title}
                  </button>
                  {st.attack?.map((a) => (
                    <button key={a.label} className="attack" disabled={!funded || !done.po || !!busy} onClick={() => runAttack(st, a)}>
                      {busy === st.id + a.label ? "시도 중…" : `공격: ${a.label}`}
                    </button>
                  ))}
                </div>
              </div>
            );
          })}
        </section>

        <aside className="side">
          <div className="card status">
            <h2>발주 상태</h2>
            {po ? (
              <>
                <div className="kv">
                  <span>액면</span>
                  <b>{fmt(po.faceValue.toNumber() / 1e6)} dUSDC</b>
                </div>
                <div className="bar">
                  <div className="fill attested" style={{ width: `${attestedPct}%` }} />
                  <div className="fill minted" style={{ width: `${mintedPct}%` }} />
                </div>
                <div className="legend">
                  <span>
                    <i className="dot attested" /> 증빙된 한도 {attestedPct}%
                  </span>
                  <span>
                    <i className="dot minted" /> 발행 {fmt(mintedPct)}%
                  </span>
                  <span>상환 {fmt(repaidPct)}%</span>
                </div>
                <ul className="ms">
                  {po.milestones.map((m: any, i: number) => (
                    <li key={i} className={m.attested ? "on" : ""}>
                      <span>{m.attested ? "✔" : "○"}</span>
                      <span>
                        {m.label} <em>{m.bps / 100}%</em>
                      </span>
                      {m.attested && <code title={hex(m.docHash)}>{hex(m.docHash).slice(0, 10)}…</code>}
                    </li>
                  ))}
                </ul>
                <a className="small" href={explorerAddr(d!.s.po!.toBase58())} target="_blank" rel="noreferrer">
                  PO 계정 보기 ↗
                </a>
              </>
            ) : (
              <p className="muted">아직 발주가 없습니다.</p>
            )}
          </div>

          {funded && (
            <div className="card">
              <h2>잔액 (dUSDC)</h2>
              <div className="kv">
                <span>공급사</span>
                <b>{fmt(bal.supplier ?? 0)}</b>
              </div>
              <div className="kv">
                <span>발주처</span>
                <b>{fmt(bal.buyer ?? 0)}</b>
              </div>
              <div className="kv">
                <span>투자자</span>
                <b>
                  {fmt(bal.investor ?? 0)} <em>· 채권 {fmt(bal.investorNote ?? 0)}</em>
                </b>
              </div>
              <div className="kv">
                <span>외부인</span>
                <b>
                  {fmt(bal.stranger ?? 0)} <em>· 채권 {fmt(bal.strangerNote ?? 0)}</em>
                </b>
              </div>
            </div>
          )}

          <div className="card log">
            <h2>온체인 기록</h2>
            {log.length === 0 && <p className="muted">실행한 거래와 차단된 공격이 여기 쌓입니다.</p>}
            <ul>
              {log.map((l, i) => (
                <li key={i} className={`k-${l.kind}`}>
                  <div className="lt">
                    <span className="tag">{l.kind === "ok" ? "성공" : l.kind === "blocked" ? "차단" : l.kind === "fail" ? "실패" : "정보"}</span>
                    <span>{l.title}</span>
                    <time>{l.t}</time>
                  </div>
                  {l.detail && <div className="ld">{l.detail}</div>}
                  {l.sigs?.map((s) => (
                    <a key={s} href={explorerTx(s)} target="_blank" rel="noreferrer">
                      {s.slice(0, 12)}… ↗
                    </a>
                  ))}
                </li>
              ))}
            </ul>
          </div>
        </aside>
      </main>

      <footer>
        데모 금액은 devnet 테스트 토큰입니다. 실제 발행은 2027년 2월 토큰증권 제도 시행 후 증권사(발행·계좌관리)와 함께하며, 단디는 마일스톤
        증빙 인프라를 맡습니다.
      </footer>
    </div>
  );
}
