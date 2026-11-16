import test from 'node:test';
import assert from 'node:assert/strict';

import {
	filterImageFiles,
	getImageDisplayUrl,
	ImageUploadController,
	LOW_RES_THRESHOLD,
	MAX_CUMULATIVE_IMAGE_SIZE_LABEL,
	MAX_IMAGE_FILE_SIZE,
	MAX_IMAGE_FILE_SIZE_LABEL,
	type ImageUploadSnapshot,
	type UploadPartBytesOptions,
	type UploadPartBytesResult,
	uploadImageAttachment,
} from '../../src/image-upload/index.js';

// ---------------------------------------------------------------------------
// filterImageFiles
// ---------------------------------------------------------------------------

test('filterImageFiles accepts supported images and rejects invalid files', () => {
	const accepted = new File(['ok'], 'ok.png', { type: 'image/png' });
	const unsupported = new File(['bad'], 'bad.txt', { type: 'text/plain' });
	const gif = new File(['gif'], 'animated.gif', { type: 'image/gif' });

	const result = filterImageFiles([accepted, unsupported, gif], 3);

	assert.deepEqual(result.accepted, [accepted]);
	assert.equal(result.rejected.length, 2);
	assert.equal(result.rejected[0]?.reason, 'unsupported_type');
	assert.equal(result.rejected[1]?.reason, 'unsupported_type');
});

test('filterImageFiles rejects oversized images with the configured size label', () => {
	const tooLarge = new File([new Uint8Array(MAX_IMAGE_FILE_SIZE + 1)], 'too-large.png', { type: 'image/png' });

	const result = filterImageFiles([tooLarge], 1);

	assert.deepEqual(result.accepted, []);
	assert.equal(result.rejected.length, 1);
	assert.equal(result.rejected[0]?.reason, 'file_too_large');
	assert.match(result.rejected[0]?.message ?? '', new RegExp(MAX_IMAGE_FILE_SIZE_LABEL));
});

test('filterImageFiles rejects second image when cumulative size exceeds 5 MB', () => {
	// Two images each just under the per-file 2 MB limit but together > 5 MB.
	const img1 = new File([new Uint8Array(MAX_IMAGE_FILE_SIZE - 1)], 'receipt1.jpg', { type: 'image/jpeg' });
	const img2 = new File([new Uint8Array(MAX_IMAGE_FILE_SIZE - 1)], 'receipt2.jpg', { type: 'image/jpeg' });
	const img3 = new File([new Uint8Array(MAX_IMAGE_FILE_SIZE - 1)], 'receipt3.jpg', { type: 'image/jpeg' });

	const result = filterImageFiles([img1, img2, img3], 3, 0);

	assert.equal(result.accepted.length, 2);
	assert.equal(result.rejected.length, 1);
	assert.equal(result.rejected[0]?.reason, 'file_too_large');
	assert.match(result.rejected[0]?.message ?? '', new RegExp(MAX_CUMULATIVE_IMAGE_SIZE_LABEL));
});

test('filterImageFiles accounts for already-attached images in cumulative size', () => {
	// Simulate 4 MB already attached; a new 1.5 MB image would push total past 5 MB.
	const existingSize = 4 * 1024 * 1024;
	const img = new File([new Uint8Array(1.5 * 1024 * 1024)], 'photo.jpg', { type: 'image/jpeg' });

	const result = filterImageFiles([img], 1, existingSize);

	assert.equal(result.accepted.length, 0);
	assert.equal(result.rejected.length, 1);
	assert.equal(result.rejected[0]?.reason, 'file_too_large');
	assert.match(result.rejected[0]?.message ?? '', /exceed/i);
});

// ---------------------------------------------------------------------------
// ImageUploadController — basic flow
// ---------------------------------------------------------------------------

test('ImageUploadController caps attachments at two files', async () => {
	const controller = new ImageUploadController({
		fetchImpl: successFetch(),
		uploadImpl: successUpload(),
		createObjectURL: objectUrlFactory().create,
		enableCompression: false,
		logger: quietLogger,
	});

	try {
		controller.addFiles([
			new File(['one'], 'one.png', { type: 'image/png' }),
			new File(['two'], 'two.png', { type: 'image/png' }),
			new File(['three'], 'three.png', { type: 'image/png' }),
		]);

		const snapshot = await waitForSnapshot(controller, (s) => s.images.length === 2);
		assert.equal(snapshot.images.length, 2);
		assert.equal(snapshot.rejectedFiles.length, 1);
		assert.equal(snapshot.rejectedFiles[0]?.reason, 'too_many_files');
	} finally {
		controller.destroy();
	}
});

test('ImageUploadController exposes rejected oversized files immediately', () => {
	const controller = new ImageUploadController({
		fetchImpl: successFetch(),
		uploadImpl: successUpload(),
		createObjectURL: objectUrlFactory().create,
		enableCompression: false,
		logger: quietLogger,
	});

	try {
		controller.addFiles([
			new File([new Uint8Array(MAX_IMAGE_FILE_SIZE + 1)], 'huge.png', { type: 'image/png' }),
		]);

		const snapshot = controller.getSnapshot();
		assert.equal(snapshot.images.length, 0);
		assert.equal(snapshot.rejectedFiles.length, 1);
		assert.equal(snapshot.rejectedFiles[0]?.reason, 'file_too_large');
		assert.match(snapshot.rejectedFiles[0]?.message ?? '', new RegExp(MAX_IMAGE_FILE_SIZE_LABEL));
	} finally {
		controller.destroy();
	}
});

test('filterImageFiles rejects when cumulative size would be exceeded — receipt scenario', () => {
	// Mirrors the real-world case: first receipt (1 MB) already attached,
	// second receipt (1 MB) would push total past 5 MB when existing is 4.5 MB.
	const existing = 4.5 * 1024 * 1024;
	const receipt = new File([new Uint8Array(1 * 1024 * 1024)], 'receipt-back.jpg', { type: 'image/jpeg' });

	const { accepted, rejected } = filterImageFiles([receipt], 1, existing);

	assert.equal(accepted.length, 0);
	assert.equal(rejected.length, 1);
	assert.equal(rejected[0]?.reason, 'file_too_large');
	assert.match(rejected[0]?.message ?? '', /total size/i);
});

test('ImageUploadController upload succeeds and exposes ossUrl', async () => {
	const controller = new ImageUploadController({
		fetchImpl: successFetch(),
		uploadImpl: successUpload(),
		createObjectURL: objectUrlFactory().create,
		enableCompression: false,
		logger: quietLogger,
	});

	try {
		controller.addFiles([new File(['photo'], 'photo.jpg', { type: 'image/jpeg' })]);
		const snapshot = await waitForSnapshot(controller, (s) => s.ossUrls.length === 1);

		assert.equal(snapshot.isUploading, false);
		assert.equal(snapshot.hasUploadError, false);
		assert.match(snapshot.ossUrls[0] ?? '', /bucket\.oss\.example\.com/);
	} finally {
		controller.destroy();
	}
});

test('ImageUploadController marks low-res flag from file meta', async () => {
	// In Node.js, measureImageDimensions returns null (no Image API).
	// isLowResolution comes from the meta we set in _processAndUpload.
	// We verify the flag propagates correctly through handleFileAdded.
	const controller = new ImageUploadController({
		fetchImpl: successFetch(),
		uploadImpl: successUpload(),
		createObjectURL: objectUrlFactory().create,
		enableCompression: false,
		logger: quietLogger,
	});

	try {
		controller.addFiles([new File(['tiny'], 'receipt.jpg', { type: 'image/jpeg' })]);
		// In Node.js the dimension check always returns null → isLowResolution = false.
		// This test confirms isLowResolution is false (not undefined) in the snapshot.
		const snapshot = await waitForSnapshot(controller, (s) => s.images.length === 1);
		assert.equal(typeof snapshot.images[0]?.isLowResolution, 'boolean');
		assert.equal(snapshot.images[0]?.isLowResolution, false);
	} finally {
		controller.destroy();
	}
});

test('ImageUploadController reports upload progress via uploadImpl', async () => {
	const progressValues: number[] = [];

	const controller = new ImageUploadController({
		fetchImpl: successFetch(),
		uploadImpl: async ({ body, size, onProgress, onComplete }) => {
			const total = size ?? (body instanceof Blob ? body.size : 0);
			// Simulate 3 progress ticks: 33%, 66%, 100%.
			for (const loaded of [Math.floor(total * 0.33), Math.floor(total * 0.66), total]) {
				onProgress?.({ loaded, lengthComputable: true });
			}
			onComplete?.('etag-123');
			return { ETag: 'etag-123' };
		},
		createObjectURL: objectUrlFactory().create,
		enableCompression: false,
		logger: quietLogger,
	});

	const unsub = controller.subscribe((snapshot) => {
		const pct = snapshot.images[0]?.uploadProgress;
		if (pct !== undefined) progressValues.push(pct);
	});

	try {
		controller.addFiles([new File([new Uint8Array(300)], 'photo.jpg', { type: 'image/jpeg' })]);
		await waitForSnapshot(controller, (s) => s.ossUrls.length === 1);

		// Should have seen at least one intermediate progress value before 100.
		assert.ok(progressValues.length > 0, 'expected at least one progress event');
		const last = controller.getSnapshot().images[0];
		assert.equal(last?.uploadProgress, undefined, 'progress cleared after upload');
		assert.equal(last?.uploading, false);
	} finally {
		unsub();
		controller.destroy();
	}
});

test('ImageUploadController maps presign failures to image errors', async () => {
	const controller = new ImageUploadController({
		fetchImpl: async () =>
			new Response(JSON.stringify({ detail: 'OSS image upload is not configured.' }), {
				status: 503,
				headers: { 'Content-Type': 'application/json' },
			}),
		uploadImpl: successUpload(),
		createObjectURL: objectUrlFactory().create,
		enableCompression: false,
		logger: quietLogger,
	});

	try {
		controller.addFiles([new File(['image'], 'image.png', { type: 'image/png' })]);
		const snapshot = await waitForSnapshot(controller, (s) => s.hasUploadError);
		assert.equal(snapshot.images[0]?.uploading, false);
		assert.equal(snapshot.images[0]?.error, 'OSS image upload is not configured.');
	} finally {
		controller.destroy();
	}
});

test('ImageUploadController remove and clear revoke preview URLs', async () => {
	const objectUrls = objectUrlFactory();
	const controller = new ImageUploadController({
		fetchImpl: successFetch(),
		uploadImpl: successUpload(),
		createObjectURL: objectUrls.create,
		revokeObjectURL: objectUrls.revoke,
		enableCompression: false,
		logger: quietLogger,
	});

	try {
		controller.addFiles([new File(['one'], 'one.png', { type: 'image/png' })]);
		await waitForSnapshot(controller, (s) => s.ossUrls.length === 1);
		controller.addFiles([new File(['two'], 'two.png', { type: 'image/png' })]);

		const uploaded = await waitForSnapshot(
			controller,
			(s) => s.images.length === 2 && s.ossUrls.length === 2,
		);

		const previewUrl0 = uploaded.images[0]!.previewUrl;
		const previewUrl1 = uploaded.images[1]!.previewUrl;

		controller.removeImage(previewUrl0);
		assert.ok(objectUrls.revoked.includes(previewUrl0), 'preview URL of removed image should be revoked');
		assert.equal(controller.getSnapshot().images.length, 1);

		controller.clearImages();
		assert.ok(objectUrls.revoked.includes(previewUrl1), 'preview URL of cleared image should be revoked');
		assert.equal(controller.getSnapshot().images.length, 0);
	} finally {
		controller.destroy();
	}
});

// ---------------------------------------------------------------------------
// uploadImageAttachment
// ---------------------------------------------------------------------------

test('uploadImageAttachment presigns and resolves the OSS object URL', async () => {
	const presignCalls: Array<{ url: string; body: unknown }> = [];
	const fetchImpl: typeof fetch = async (input, init) => {
		presignCalls.push({ url: String(input), body: JSON.parse(String(init?.body)) });
		return new Response(
			JSON.stringify({
				upload_url: 'https://oss.example.com/upload',
				object_url: 'https://bucket.oss.example.com/image.png',
			}),
			{ status: 200, headers: { 'Content-Type': 'application/json' } },
		);
	};

	const objectUrl = await uploadImageAttachment(
		new File(['image'], 'image.png', { type: 'image/png' }),
		{ apiBase: 'https://app.example.com', fetchImpl, uploadImpl: successUpload() },
	);

	assert.equal(objectUrl, 'https://bucket.oss.example.com/image.png');
	assert.equal(presignCalls[0]?.url, 'https://app.example.com/api/upload/presign');
	assert.deepEqual(presignCalls[0]?.body, { filename: 'image.png', content_type: 'image/png', size: 5 });
});

test('uploadImageAttachment rejects when presign returns no URLs', async () => {
	await assert.rejects(
		() =>
			uploadImageAttachment(new File(['img'], 'img.jpg', { type: 'image/jpeg' }), {
				fetchImpl: async () =>
					new Response(JSON.stringify({}), {
						status: 200,
						headers: { 'Content-Type': 'application/json' },
					}),
				uploadImpl: successUpload(),
			}),
		/missing required URLs/i,
	);
});

// ---------------------------------------------------------------------------
// getImageDisplayUrl
// ---------------------------------------------------------------------------

test('getImageDisplayUrl leaves local URLs alone and proxies remote images', () => {
	assert.equal(
		getImageDisplayUrl('blob:https://app.example.com/id'),
		'blob:https://app.example.com/id',
	);
	assert.equal(
		getImageDisplayUrl('data:image/png;base64,abc'),
		'data:image/png;base64,abc',
	);
	assert.equal(
		getImageDisplayUrl('https://bucket.oss.example.com/image.png'),
		'/api/upload/image?url=https%3A%2F%2Fbucket.oss.example.com%2Fimage.png',
	);
	assert.equal(
		getImageDisplayUrl('https://bucket.oss.example.com/image.png', {
			apiBase: 'https://bff.example.com',
		}),
		'https://bff.example.com/api/upload/image?url=https%3A%2F%2Fbucket.oss.example.com%2Fimage.png',
	);
});

// ---------------------------------------------------------------------------
// LOW_RES_THRESHOLD constant sanity check
// ---------------------------------------------------------------------------

test('LOW_RES_THRESHOLD is 300px', () => {
	assert.equal(LOW_RES_THRESHOLD, 300);
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function successFetch(): typeof fetch {
	let counter = 0;
	return async (input) => {
		const url = String(input);
		if (url.includes('/api/upload/presign')) {
			counter += 1;
			return new Response(
				JSON.stringify({
					upload_url: `https://oss.example.com/upload-${counter}`,
					object_url: `https://bucket.oss.example.com/image-${counter}.png`,
				}),
				{ status: 200, headers: { 'Content-Type': 'application/json' } },
			);
		}
		return new Response(null, { status: 200 });
	};
}

function successUpload(): (params: UploadPartBytesOptions) => Promise<UploadPartBytesResult> {
	return async ({ size, body, onProgress, onComplete }) => {
		const total = size ?? (body instanceof Blob ? body.size : 0);
		onProgress?.({ loaded: total, lengthComputable: true });
		onComplete?.('etag-test');
		return { ETag: 'etag-test' };
	};
}

function objectUrlFactory() {
	let counter = 0;
	const revoked: string[] = [];
	return {
		revoked,
		create: () => {
			counter += 1;
			return `blob:test-${counter}`;
		},
		revoke: (url: string) => {
			revoked.push(url);
		},
	};
}

function waitForSnapshot(
	controller: ImageUploadController,
	predicate: (snapshot: ImageUploadSnapshot) => boolean,
): Promise<ImageUploadSnapshot> {
	const initial = controller.getSnapshot();
	if (predicate(initial)) return Promise.resolve(initial);

	return new Promise((resolve, reject) => {
		const timeout = setTimeout(() => {
			unsubscribe();
			reject(new Error('Timed out waiting for image upload snapshot'));
		}, 2_000);
		const unsubscribe = controller.subscribe((snapshot) => {
			if (!predicate(snapshot)) return;
			clearTimeout(timeout);
			unsubscribe();
			resolve(snapshot);
		});
	});
}

const quietLogger = { warn: () => {} };
