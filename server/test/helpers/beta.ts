/** The account's code as the help page shows it. */
export async function demoCode(app: any, gate: string, email: string): Promise<string> {
  const page = (await app.inject({ method: 'GET', url: '/beta/help', headers: { cookie: gate } })).body as string;
  return page.match(new RegExp(`data-code="${email}">[^<]*<b>([^<]+)</b>`))![1].replace(' ', '');
}

