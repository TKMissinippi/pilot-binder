// Screens whose code is loaded when they are opened, not all at once when PTR starts.
//
// A page left open while PTR is updated still asks for the files of the version it came from, and those are gone. The
// screen then says so and offers to reload. It never reloads by itself, and it takes only its own place on the page:
// anything half filled in elsewhere stays as it is.
//
// Not React.lazy: it draws a screen that has just arrived in a way that may be thrown away and started again, and some
// screens pick something up as they are first drawn (the message left by the page before, ui.tsx takeFlash). Here a
// screen is drawn once, and one that is already loaded shows at once.
import { useEffect, useState, type ComponentType, type ReactNode } from 'react';
import { Loading } from './ui';

function Stale() {
  return (
    <div className="flash warn" role="alert" data-testid="screen-stale">
      <span>This page could not be opened. PTR may have been updated since you opened it, or the connection dropped.</span>
      <button type="button" className="btn small" onClick={() => location.reload()}>Reload PTR</button>
    </div>
  );
}
const Nothing = () => null;

export type Screen<P> = ComponentType<P> & { preload: () => void };
type PropsOf<C> = C extends (props: infer P) => unknown ? P : never;

/** A component from a file that is loaded when it is first shown, or a little before with preload(). `wait`: what shows
 *  until then. `quiet`: nothing shows until then, nor when it can't be loaded (for something extra on a page). */
export function screen<M, K extends keyof M>(load: () => Promise<M>, name: K, o: { wait?: ReactNode; quiet?: boolean } = {}): Screen<PropsOf<M[K]>> {
  type P = PropsOf<M[K]>;
  let loaded: ComponentType<any> | null = null;
  let started: Promise<void> | null = null;
  const start = () => (started ??= load().then((m) => { loaded = m[name] as ComponentType<any>; }, () => { loaded = o.quiet ? Nothing : Stale; }));
  function Screen(props: P & object) {
    const [Page, setPage] = useState<ComponentType<any> | null>(() => loaded);
    useEffect(() => {
      if (Page) return;
      let live = true;
      void start().then(() => { if (live) setPage(() => loaded); });
      return () => { live = false; };
    }, [Page]);
    return Page ? <Page {...props} /> : <>{o.quiet ? null : o.wait ?? <Loading />}</>;
  }
  return Object.assign(Screen as unknown as ComponentType<P>, { preload: () => { void start(); } });
}
