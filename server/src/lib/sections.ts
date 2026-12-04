// The 25 PTR sections, in the Training Master's order and wording.
export const SECTIONS = [
  { num: '01', name: 'Aviation Document Booklet' },
  { num: '02', name: 'AOSH' },
  { num: '03', name: 'Aeromedical' },
  { num: '04', name: 'Safety & Aircraft Training' },
  { num: '05', name: 'Winter OPS' },
  { num: '06', name: 'Maintenance Training' },
  { num: '07', name: 'Dangerous Goods' },
  { num: '08', name: 'High Altitude Training' },
  { num: '09', name: 'Aircraft Service and Ground Handling' },
  { num: '10', name: 'Elementary' },
  { num: '11', name: 'BE20' },
  { num: '12', name: 'PA31' },
  { num: '13', name: 'C550' },
  { num: '14', name: 'C208B' },
  { num: '15', name: 'BE20 Flight Training' },
  { num: '16', name: 'PA31 Flight Training' },
  { num: '17', name: 'C550 Flight Training' },
  { num: '18', name: 'C208B Flight Training' },
  { num: '19', name: 'E.F.B.' },
  { num: '20', name: 'Avionics' },
  { num: '21', name: 'Right Seat Conversion' },
  { num: '22', name: 'Controlled Flight Into Terrain' },
  { num: '23', name: 'CRM' },
  { num: '24', name: 'Airport Training' },
  { num: '25', name: 'Miscellaneous' },
] as const;

// Independent tags given to pilots, and the positions (combined tags) they make. Positions match the
// Training Master's role columns, so its requirements import unchanged.
export const AIRCRAFT_TAGS = [
  { name: 'BE20', fleet: 'BE20' }, { name: 'C550 Garmin', fleet: 'C550' }, { name: 'C550 Proline', fleet: 'C550' }, { name: 'C208B', fleet: 'C208B' },
] as const;
export const SEAT_TAGS = ['Captain', 'F/O'] as const;
export const POSITION_TAGS = AIRCRAFT_TAGS.flatMap((a) => SEAT_TAGS.map((seat) => ({ name: `${a.name} ${seat}`, fleet: a.fleet, aircraft: a.name, seat })));
export const EXTRA_TAGS = ['Medevac', 'Right seat'] as const;
export const FLEETS = ['BE20', 'C550', 'C208B'] as const;
