import fs from 'node:fs';
import path from 'node:path';

describe('dashboard documentation page', () => {
	it('is reachable from navigation and includes user and operator guidance', () => {
		const html = fs.readFileSync(path.join(process.cwd(), 'public', 'admin', 'dashboard.html'), 'utf8');

		expect(html).toContain('activeView === \'docs\'');
		expect(html).toContain('>Docs</button>');
		expect(html).toContain('!help');
		expect(html).toContain('Keep credentials private.');
	});

	it('provides separate in-doc navigation for the guide topics', () => {
		const html = fs.readFileSync(path.join(process.cwd(), 'public', 'admin', 'dashboard.html'), 'utf8');

		expect(html).toContain("docsPage = ref('getting-started')");
		for (const section of ['getting-started', 'commands', 'economy', 'dashboard', 'setup', 'troubleshooting']) {
			expect(html).toContain(`docsPage === '${section}'`);
		}
	});

	it('keeps the economy currency setting concise and documents its meaning in Docs', () => {
		const html = fs.readFileSync(path.join(process.cwd(), 'public', 'admin', 'dashboard.html'), 'utf8');

		expect(html).toContain('<label for="economy-currency-name">Currency name</label>');
		expect(html).not.toContain("Name displayed for the bot's economy balance");
		expect(html).not.toContain('This name is used in economy command messages and dashboard balances.');
		expect(html).toContain('The default name is <code>points</code>. This bot economy is separate from Twitch Channel Points.');
	});
});
