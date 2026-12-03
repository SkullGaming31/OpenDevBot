import logger from '../src/util/logger';

describe('shared test mocks', () => {
	it('keeps the logger auto-mocked after modules are reset', () => {
		expect(jest.isMockFunction(logger.info)).toBe(true);
		jest.resetModules();
		const reloaded = require('../src/util/logger') as typeof import('../src/util/logger');
		expect(jest.isMockFunction(reloaded.default.info)).toBe(true);
	});
});
