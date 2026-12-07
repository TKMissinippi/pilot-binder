// Which training items are essential certificates (the pilot can't be rostered when one is expired or missing), suggested from the Canadian
// Aviation Regulations. New items from the demo seed and the training master import start with this list; the admin
// reviews it on the Training page (Choose essential certificates) and saves it. Matched on the item's name, so it works
// for the company's own training master. Items added by hand on the Training page still start essential.
export interface EssentialReason { reason: string }

const RULES: [RegExp, string][] = [
  [/^pilot licence|^permits and ratings/i, 'Licence and ratings must be valid to act as a flight crew member (CAR 401.03).'],
  [/^medical certificate/i, 'A valid medical is part of the licence (CAR 404.03).'],
  [/^radio licence/i, 'Radio operator certificate needed to use the aircraft radio (Radiocommunication Regulations).'],
  [/recurrent training and pp?c|\bppc\b|\bpcc\b/i, 'Pilot proficiency check / competency check (CAR 703.88, 704.108, 705.106).'],
  [/initial flight training|line indoc/i, 'Initial aircraft type and line training before flying the line (CAR 703.98(2), 704.115(2)).'],
  [/technical ground school/i, 'Initial and annual aircraft type training (CAR 703.98(2)(c)(i)).'],
  [/emergency (course|procedures)/i, 'Initial and annual emergency procedures training (CAR 703.98(2)(c)(iii)).'],
  [/as&gh|servicing and ground handling/i, 'Aircraft servicing and ground handling training (CAR 703.98(2)(c)(ii)).'],
  [/surface contamination|de-?ice training|airborne icing/i, 'Aircraft surface contamination training (CAR 703.98(2)(c)(v), 602.11).'],
  [/company indoctrination/i, 'Company indoctrination training (CAR 703.98(2)(a)).'],
  [/\bcrm\b/i, 'Crew resource management training (Commercial Air Service Standards 723/724/725, CRM).'],
  [/dangerous goods/i, 'Dangerous goods training certificate (TDG Regulations, Part 6).'],
  [/fatigue management/i, 'Flight crew fatigue management training (CAR 703.98(4), 704.115(4)).'],
];

/** The CARs reason this item is an essential certificate, or null when it is not (company, workplace or optional training). */
export function carsEssential(name: string): EssentialReason | null {
  for (const [re, reason] of RULES) if (re.test(name)) return { reason };
  return null;
}
