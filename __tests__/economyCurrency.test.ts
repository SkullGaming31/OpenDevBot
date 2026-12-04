import DashboardSettings from '../src/database/models/dashboardSettings';
import { closeSqliteDatabase } from '../src/database/sqliteConnection';
import { getEconomyCurrencyName, saveEconomyCurrencyName } from '../src/services/economyCurrency';
import { useInMemorySqliteDatabase } from './sqliteTestSetup';

useInMemorySqliteDatabase();

describe('economy currency name', () => {
	test('uses the default currency while SQLite is disconnected', async () => {
		closeSqliteDatabase();

		await expect(getEconomyCurrencyName()).resolves.toBe('points');
	});

	test('persists and returns a trimmed configured currency name', async () => {
		await expect(saveEconomyCurrencyName('  stardust  ')).resolves.toBe('stardust');

		await expect(getEconomyCurrencyName()).resolves.toBe('stardust');
		await expect(DashboardSettings.findById('dashboard-economy').lean())
			.resolves.toMatchObject({ economy: { currencyName: 'stardust' } });
	});

	test.each([undefined, '', '   '])('falls back when the configured currency is empty (%s)', async currencyName => {
		await DashboardSettings.create({
			_id: 'dashboard-economy',
			economy: { currencyName: currencyName as string },
		});

		await expect(getEconomyCurrencyName()).resolves.toBe('points');
	});
});
