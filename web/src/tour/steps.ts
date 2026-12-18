// "Show me around": a short tour of PTR for the person's own role, pointing at the real buttons on the screen.
// Pilots get the phone app's tour; training captains, the chief pilot and admins get the office app's, each with only
// the screens their role has. Auditors get none. The words live here so they are easy to change.
export type TourRole = 'pilot' | 'training_captain' | 'chief_pilot' | 'admin';
/** `target` is the thing on the screen the step points at (a CSS selector); a step whose target this person does not
 *  have at all (no Rotations in their menu, say) is left out. `only` limits a step to some roles. */
export type TourStep = { title: string; text: string; target?: string; only?: TourRole[] };

const PILOT: TourStep[] = [
  { title: 'Welcome to PTR', text: 'This is your own training record: every licence, medical, certificate and course, with the day each one runs out. Here is a one-minute look around.' },
  { title: 'Your status', target: '[data-tour=overall]', text: 'This box says how you stand. Green means everything is current, amber means something is due soon, red means something has expired or is missing. Below it, every item is listed: tap one to see its date and what renews it.' },
  { title: 'Scan and send', target: '[data-tour=scan]', text: 'Got a new medical, licence or certificate? Tap Scan to take a photo of it, or pick a PDF. It goes to the office to be checked.' },
  { title: 'After you send', target: '[data-tour=waiting]', text: 'What you sent is counted here as waiting until the office approves it. If it is sent back, a red note on this screen tells you why, with a button to send it again.' },
  { title: 'Library', target: '[data-tour=reading]', text: 'Memos to read and sign, and the company manuals. A number on this tab means something is waiting for your signature.' },
  { title: 'Reminders', target: '[data-tour=alerts]', text: 'PTR reminds you before something runs out, and tells you when the office has answered.' },
  { title: 'My info', target: '[data-tour=me]', text: 'Your details, and the switch that lets reminders reach this phone. You can see this tour again from here any time.' },
];

const OFFICE: TourStep[] = [
  { title: 'Welcome to PTR', text: 'PTR keeps every pilot\'s training record in one place, ready for a Transport Canada audit. Here is a one-minute look at what is yours to do.' },
  { title: 'Dashboard', target: '[data-tour="/"]', only: ['training_captain'], text: 'Who on your aircraft has something expired, missing or coming due. Pick a tile to see the people behind the number.' },
  { title: 'Dashboard', target: '[data-tour="/"]', only: ['chief_pilot', 'admin'], text: 'Who has something expired, missing or coming due, and on what day. Pick a tile to see the people behind the number.' },
  { title: 'Library', target: '[data-tour="/library"]', text: 'Everyone\'s binder. Open a person to see their record section by section, add a record for them, or fill in a check or training form.' },
  { title: 'Approval queue', target: '[data-tour="/approvals"]', text: 'Documents people sent in that are waiting for a yes or no, forms waiting for your signature, and what you sent yourself. The number shows how many need you.' },
  { title: 'Calendar', target: '[data-tour="/calendar"]', text: 'Training that is booked: who, what and when.' },
  { title: 'Reports', target: '[data-tour="/reports"]', text: 'Expiry reports to plan training ahead, and Crew currency: who is legal to fly today.' },
  { title: 'Rotations', target: '[data-tour="/rotations"]', text: 'The monthly schedule. Build a draft, see the training that falls due around each rotation, then publish it to the pilots.' },
  { title: 'Online courses', target: '[data-tour="/courses"]', text: 'AeroStudies courses: assign them, and see who is late.' },
  { title: 'Document library', target: '[data-tour="/reading"]', text: 'Memos and manuals people must read and sign, and who has not signed yet.' },
  { title: 'Admin tools', target: '[data-tour="/admin-tools"]', text: 'Setting PTR up: users and what each may do, what each job requires, reminders, getting paper records in, backups and updates.' },
  { title: 'Your own binder', target: '[data-tour=own-binder]', text: 'You have a training record of your own too. This opens it, the same way the pilots see theirs.' },
  { title: 'That is it', target: '[data-tour=replay]', text: 'You can see this tour again any time from Show me around, here in the menu.' },
];

/** The steps for a role, before the ones whose target is missing on this screen are dropped (Tour.tsx). */
export const stepsFor = (role: TourRole): TourStep[] => (role === 'pilot' ? PILOT : OFFICE).filter((s) => !s.only || s.only.includes(role));
export const tourRole = (role: string): TourRole | null => (role === 'pilot' || role === 'training_captain' || role === 'chief_pilot' || role === 'admin' ? role : null);

// Seen once per person on each device. Kept on the device: it is only a convenience, and the tour can always be replayed.
const key = (userId: number) => `pb.tour.${userId}`;
export const tourSeen = (userId: number) => { try { return localStorage.getItem(key(userId)) === 'done'; } catch { return true; } };
export const markTourSeen = (userId: number) => { try { localStorage.setItem(key(userId), 'done'); } catch { /* private mode */ } };
