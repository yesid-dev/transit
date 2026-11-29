import { describe, expect, test } from 'vitest';
import * as layout from './layout';

describe('shared copy fragment characterization', () => {
	test('exports articleCopy beside its component owner', () => {
		expect(layout).toHaveProperty('articleCopy');
	});
});
