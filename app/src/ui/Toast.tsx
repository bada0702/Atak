import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from 'react';

/** alert()·confirm() 대신 쓰는 화면 알림. 조작을 막지 않고, 장갑을 낀 채로도 눌러 닫을 수 있다. */
export type Tone = 'info' | 'ok' | 'warn' | 'bad';
interface Toast { id: number; text: string; tone: Tone }
type Show = (text: string, tone?: Tone, ms?: number) => void;

const Ctx = createContext<Show>(() => {});
export const useToast = () => useContext(Ctx);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [list, setList] = useState<Toast[]>([]);
  const seq = useRef(0);
  const show = useCallback<Show>((text, tone = 'info', ms = 3200) => {
    const id = ++seq.current;
    setList(l => [...l.slice(-3), { id, text, tone }]);
    window.setTimeout(() => setList(l => l.filter(t => t.id !== id)), ms);
    if (tone === 'bad' || tone === 'warn') navigator.vibrate?.(tone === 'bad' ? [60, 40, 60] : 40);
  }, []);
  return (
    <Ctx.Provider value={show}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {list.map(t => (
          <button key={t.id} type="button" className={`toast lg ${t.tone}`} onClick={() => setList(l => l.filter(x => x.id !== t.id))}>
            {t.text}
          </button>
        ))}
      </div>
    </Ctx.Provider>
  );
}
