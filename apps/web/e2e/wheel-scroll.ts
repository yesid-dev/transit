import { expect, type Locator, type Page } from '@playwright/test';

/**
 * Ask the page for one animation frame before reading scroll layout after a single mouse wheel.
 *
 * When Chromium finds a wheel's scroll target on the main thread (for example inside a rounded,
 * clipped card or overlay), a frame tick during that lookup can leave the scroll queued on the
 * compositor until the next frame, and a still page asks for none. Asking for one frame per read
 * lets the queued scroll commit without sending a second wheel or raising the timeout.
 */
export async function readAfterFrame<T>(page: Page, read: () => Promise<T>): Promise<T> {
	await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => done())));
	return read();
}

/** Move the pointer to the centre of `target` and send one mouse wheel event. */
export async function wheelOver(
	page: Page,
	target: Locator,
	deltaX: number,
	deltaY: number,
): Promise<void> {
	const box = (await target.boundingBox())!;
	expect(box).not.toBeNull();
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
	await page.mouse.wheel(deltaX, deltaY);
}
