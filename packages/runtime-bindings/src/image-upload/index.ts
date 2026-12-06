import { httpFetch } from '../core/http.js';
import Uppy, { type Body, type Meta, type UppyFile } from '@uppy/core';
import AwsS3, {
	type AwsS3UploadParameters,
} from '@uppy/aws-s3';

export const MAX_IMAGE_ATTACHMENTS = 2;
export const MAX_IMAGE_FILE_SIZE = 2 * 1024 * 1024;       // 2 MB per image
export const MAX_CUMULATIVE_IMAGE_SIZE = 5 * 1024 * 1024; // 5 MB total
export const IMAGE_UPLOAD_TIMEOUT_MS = 60_000;
export const IMAGE_COMPRESS_QUALITY = 0.82;
export const IMAGE_COMPRESS_MAX_DIMENSION = 1920;
export const MAX_IMAGE_FILE_SIZE_LABEL = formatImageFileSize(MAX_IMAGE_FILE_SIZE);
export const MAX_CUMULATIVE_IMAGE_SIZE_LABEL = formatImageFileSize(MAX_CUMULATIVE_IMAGE_SIZE);

export const ALLOWED_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;

export type AllowedImageType = (typeof ALLOWED_IMAGE_TYPES)[number];

// Images below this threshold on either dimension get a low-res warning.
export const LOW_RES_THRESHOLD = 300;

export type AttachedImage = {
	previewUrl: string;
	ossUrl?: string;
	uploading: boolean;
	uploadProgress?: number; // 0–100, only set while uploading
	error?: string;
	isLowResolution?: boolean;
	file: File;
};

export type ImageUploadSnapshot = {
	images: AttachedImage[];
	ossUrls: string[];
	isUploading: boolean;
	hasUploadError: boolean;
	rejectedFiles: ImageUploadRejectedFile[];
};

export type ImageUploadRejectedFile = {
	file: File;
	reason: 'unsupported_type' | 'file_too_large' | 'too_many_files' | 'restriction_failed';
	message: string;
};

export type FilterImageFilesResult = {
	accepted: File[];
	rejected: ImageUploadRejectedFile[];
};

export type PresignUploadResponse = {
	upload_url: string;
	object_url: string;
	object_key?: string;
};

export type UploadImageOptions = {
	apiBase?: string;
	presignPath?: string;
	timeoutMs?: number;
	fetchImpl?: typeof fetch;
};

export type ImageUploadControllerOptions = UploadImageOptions & {
	createObjectURL?: (file: Blob) => string;
	revokeObjectURL?: (url: string) => void;
	enableCompression?: boolean;
	logger?: Pick<Console, 'warn'>;
	/** Override the OSS PUT step — used in tests to avoid XHR (unavailable in Node.js). */
	uploadImpl?: (params: UploadPartBytesOptions) => Promise<UploadPartBytesResult>;
};

export type ImageDisplayUrlOptions = {
	apiBase?: string;
	proxyPath?: string;
};

type UploadMeta = Meta;
type UploadBody = Body & {
	location?: string;
	key?: string;
	bucket?: string;
};

export type UploadPartBytesOptions = {
	signature: AwsS3UploadParameters;
	body: FormData | Blob;
	size?: number;
	onProgress?: (event: { loaded: number; lengthComputable: boolean }) => void;
	onComplete?: (etag?: string) => void;
	signal?: AbortSignal;
};

export type UploadPartBytesResult = { ETag: string; location?: string };

type ImageUploadListener = (snapshot: ImageUploadSnapshot) => void;

type InternalAttachedImage = AttachedImage & {
	id: string;
};

const ALLOWED_IMAGE_TYPE_SET = new Set<string>(ALLOWED_IMAGE_TYPES);

let previewId = 0;

export function validateImageFile(file: File): ImageUploadRejectedFile | null {
	if (!ALLOWED_IMAGE_TYPE_SET.has(file.type)) {
		return {
			file,
			reason: 'unsupported_type',
			message: `Skipped ${file.name}: unsupported type ${file.type}`,
		};
	}
	if (file.size > MAX_IMAGE_FILE_SIZE) {
		return {
			file,
			reason: 'file_too_large',
			message: `Skipped ${file.name}: exceeds ${MAX_IMAGE_FILE_SIZE_LABEL}`,
		};
	}
	return null;
}

export function filterImageFiles(
	files: FileList | File[],
	remainingSlots: number,
	currentTotalSize = 0,
): FilterImageFilesResult {
	const accepted: File[] = [];
	const rejected: ImageUploadRejectedFile[] = [];
	const maxAccepted = Math.max(0, remainingSlots);
	let runningSize = currentTotalSize;

	for (const file of Array.from(files)) {
		if (accepted.length >= maxAccepted) {
			rejected.push({
				file,
				reason: 'too_many_files',
				message: `Skipped ${file.name}: only ${MAX_IMAGE_ATTACHMENTS} images can be attached`,
			});
			continue;
		}
		const rejection = validateImageFile(file);
		if (rejection) {
			rejected.push(rejection);
			continue;
		}
		if (runningSize + file.size > MAX_CUMULATIVE_IMAGE_SIZE) {
			rejected.push({
				file,
				reason: 'file_too_large',
				message: `Skipped ${file.name}: total size would exceed ${MAX_CUMULATIVE_IMAGE_SIZE_LABEL}`,
			});
			continue;
		}
		accepted.push(file);
		runningSize += file.size;
	}

	return { accepted, rejected };
}

export function formatImageFileSize(size: number): string {
	if (size < 1024) return `${size} B`;
	if (size < 1024 * 1024) return `${Number((size / 1024).toFixed(1))} KB`;
	return `${Number((size / (1024 * 1024)).toFixed(1))} MB`;
}

export class ImageUploadController {
	private readonly uppy: Uppy<UploadMeta, UploadBody>;
	private _compressionEnabled = false;
	private readonly _uploadImpl: ((params: UploadPartBytesOptions) => Promise<UploadPartBytesResult>) | undefined;
	private readonly listeners = new Set<ImageUploadListener>();
	private readonly imagesById = new Map<string, InternalAttachedImage>();
	private readonly idsByPreviewUrl = new Map<string, string>();
	private readonly objectUrlsById = new Map<string, string>();
	private rejectedFiles: ImageUploadRejectedFile[] = [];
	private readonly createObjectURL: (file: Blob) => string;
	private readonly revokeObjectURL: (url: string) => void;
	private readonly logger: Pick<Console, 'warn'>;
	private options: Required<Pick<UploadImageOptions, 'apiBase' | 'presignPath' | 'timeoutMs'>> &
		Pick<UploadImageOptions, 'fetchImpl'>;

	constructor(options: ImageUploadControllerOptions = {}) {
		this.options = {
			apiBase: options.apiBase ?? '',
			presignPath: options.presignPath ?? '/api/upload/presign',
			timeoutMs: options.timeoutMs ?? IMAGE_UPLOAD_TIMEOUT_MS,
			fetchImpl: options.fetchImpl,
		};
		this.createObjectURL = options.createObjectURL ?? createPreviewUrl;
		this.revokeObjectURL = options.revokeObjectURL ?? revokePreviewUrl;
		this._uploadImpl = options.uploadImpl;
		this.logger = options.logger ?? console;

		this._compressionEnabled = options.enableCompression ?? isBrowserRuntime();

		this.uppy = new Uppy<UploadMeta, UploadBody>({
			// autoProceed is false so we can compress files manually before upload starts.
			autoProceed: false,
			allowMultipleUploadBatches: true,
			logger: {
				debug: () => {},
				warn: (...args: unknown[]) => this.logger.warn(args.map(String).join(' ')),
				error: (...args: unknown[]) => this.logger.warn(args.map(String).join(' ')),
			},
			restrictions: {
				maxNumberOfFiles: MAX_IMAGE_ATTACHMENTS,
				maxFileSize: MAX_IMAGE_FILE_SIZE,
				allowedFileTypes: [...ALLOWED_IMAGE_TYPES],
			},
		});

		this.uppy.use(AwsS3, {
			shouldUseMultipart: false,
			getUploadParameters: this.getUploadParameters,
			uploadPartBytes: this.uploadPartBytes,
		});

		this.uppy.on('file-added', this.handleFileAdded);
		this.uppy.on('file-removed', this.handleFileRemoved);
		this.uppy.on('upload-progress', this.handleUploadProgress);
		this.uppy.on('upload-success', this.handleUploadSuccess);
		this.uppy.on('upload-error', this.handleUploadError);
		this.uppy.on('error', this.handleError);
		this.uppy.on('restriction-failed', this.handleRestrictionFailed);
	}

	setOptions(options: UploadImageOptions): void {
		this.options = {
			...this.options,
			...options,
			apiBase: options.apiBase ?? this.options.apiBase,
			presignPath: options.presignPath ?? this.options.presignPath,
			timeoutMs: options.timeoutMs ?? this.options.timeoutMs,
		};
	}

	addFiles(files: FileList | File[]): string[] {
		const currentTotalSize = Array.from(this.imagesById.values()).reduce((sum, img) => sum + img.file.size, 0);
		const { accepted, rejected } = filterImageFiles(files, MAX_IMAGE_ATTACHMENTS - this.imagesById.size, currentTotalSize);
		this.rejectedFiles = rejected;
		if (this.rejectedFiles.length > 0) {
			this.emit();
		}
		// Kick off async processing (measure dimensions → maybe compress → add to Uppy → upload).
		// Returns synchronously with empty ids; callers should not rely on the ids array.
		if (accepted.length > 0) {
			void this._processAndUpload(accepted);
		}
		return [];
	}

	private async _processAndUpload(files: File[]): Promise<void> {
		const ids: string[] = [];
		for (const file of files) {
			// Measure original dimensions to decide whether to compress.
			const tempUrl = this.createObjectURL(file);
			const dims = await measureImageDimensions(tempUrl);
			this.revokeObjectURL(tempUrl);

			const isLowRes = dims !== null &&
				(dims.width < LOW_RES_THRESHOLD || dims.height < LOW_RES_THRESHOLD);

			// Compress normal-quality images; skip for low-res to avoid degrading
			// already-small images (e.g. blurry receipts where pixel data matters).
			const uploadFile = (!isLowRes && this._compressionEnabled)
				? await compressImageFile(file)
				: file;

			try {
				const id = this.uppy.addFile({
					name: uploadFile.name,
					type: uploadFile.type,
					data: uploadFile,
					source: 'cairnly-image-upload',
					meta: { isLowResolution: isLowRes },
				});
				ids.push(id);
			} catch (error) {
				this.rejectedFiles = [...this.rejectedFiles, {
					file,
					reason: 'restriction_failed',
					message: errorMessage(error),
				}];
				this.logger.warn(errorMessage(error));
				this.emit();
			}
		}
		if (ids.length > 0) {
			void this.uppy.upload();
		}
	}

	clearRejectedFiles(): void {
		if (this.rejectedFiles.length === 0) {
			return;
		}
		this.rejectedFiles = [];
		this.emit();
	}

	removeImage(previewUrl: string): void {
		const id = this.idsByPreviewUrl.get(previewUrl);
		if (!id) {
			return;
		}
		this.uppy.removeFile(id);
	}

	clearImages(): void {
		this.uppy.cancelAll();
		for (const id of Array.from(this.imagesById.keys())) {
			this.deleteImage(id);
		}
		this.rejectedFiles = [];
		this.emit();
	}

	subscribe(listener: ImageUploadListener): () => void {
		this.listeners.add(listener);
		listener(this.getSnapshot());
		return () => {
			this.listeners.delete(listener);
		};
	}

	getSnapshot(): ImageUploadSnapshot {
		const images = Array.from(this.imagesById.values()).map(({ id: _id, ...image }) => ({ ...image }));
		return {
			images,
			ossUrls: images.map((image) => image.ossUrl).filter((url): url is string => Boolean(url)),
			isUploading: images.some((image) => image.uploading),
			hasUploadError: images.some((image) => Boolean(image.error)),
			rejectedFiles: this.rejectedFiles,
		};
	}

	destroy(): void {
		this.clearImages();
		this.listeners.clear();
		this.uppy.destroy();
	}

	private getUploadParameters = async (
		file: UppyFile<UploadMeta, UploadBody>,
		{ signal }: { signal?: AbortSignal } = {},
	): Promise<AwsS3UploadParameters> => {
		const uploadFile = file.data;
		const contentType = file.type || (isBlob(uploadFile) ? uploadFile.type : '') || 'application/octet-stream';
		const size = file.size ?? (isBlob(uploadFile) ? uploadFile.size : 0);
		const { signal: requestSignal, cleanup } = timeoutSignal(signal, this.options.timeoutMs);

		try {
			const fetchImpl = this.options.fetchImpl ?? httpFetch;
			const response = await fetchImpl(`${this.options.apiBase}${this.options.presignPath}`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				signal: requestSignal,
				body: JSON.stringify({
					filename: file.name,
					content_type: contentType,
					size,
				}),
			});
			if (!response.ok) {
				throw new Error(await responseErrorMessage(response, `Presign failed (${response.status})`));
			}

			const presign = (await response.json()) as Partial<PresignUploadResponse>;
			if (!presign.upload_url || !presign.object_url) {
				throw new Error('Upload presign response was missing required URLs');
			}

			this.objectUrlsById.set(file.id, presign.object_url);
			return {
				method: 'PUT',
				url: presign.upload_url,
				fields: {},
				expires: Math.ceil(this.options.timeoutMs / 1000),
				headers: { 'Content-Type': contentType },
			};
		} finally {
			cleanup();
		}
	};

	private uploadPartBytes = (params: UploadPartBytesOptions): Promise<UploadPartBytesResult> => {
		if (this._uploadImpl) return this._uploadImpl(params);
		const { signature, body, size, onProgress, onComplete, signal } = params;
		// Use XHR instead of fetch so upload.onprogress fires during the PUT,
		// giving us real mid-upload progress rather than a single 100% at the end.
		return new Promise((resolve, reject) => {
			const xhr = new XMLHttpRequest();
			const { signal: requestSignal, cleanup } = timeoutSignal(signal, this.options.timeoutMs);

			const abort = () => { xhr.abort(); reject(new DOMException('Upload timed out - please try again', 'AbortError')); };
			if (requestSignal.aborted) { abort(); return; }
			requestSignal.addEventListener('abort', abort, { once: true });

			xhr.upload.onprogress = (e) => {
				if (e.lengthComputable) {
					onProgress?.({ loaded: e.loaded, lengthComputable: true });
				}
			};

			xhr.onload = () => {
				requestSignal.removeEventListener('abort', abort);
				cleanup();
				if (xhr.status < 200 || xhr.status >= 300) {
					reject(new Error(`OSS upload failed (${xhr.status})`));
					return;
				}
				onProgress?.({ loaded: size ?? bodySize(body), lengthComputable: true });
				const etag = xhr.getResponseHeader('etag') ?? '';
				onComplete?.(etag);
				resolve({ ETag: etag, location: xhr.getResponseHeader('location') ?? undefined });
			};

			xhr.onerror = () => { requestSignal.removeEventListener('abort', abort); cleanup(); reject(new Error('OSS upload failed')); };
			xhr.onabort = () => { cleanup(); };

			xhr.open(signature.method ?? 'PUT', signature.url);
			for (const [key, value] of Object.entries(signature.headers ?? {})) {
				xhr.setRequestHeader(key, value as string);
			}
			xhr.send(body instanceof FormData ? body : body as Blob);
		});
	};

	private handleFileAdded = (file: UppyFile<UploadMeta, UploadBody>): void => {
		const attachedFile = toAttachedFile(file);
		const previewUrl = this.createObjectURL(attachedFile);
		// isLowResolution was already measured in _processAndUpload before addFile was called.
		const isLowResolution = Boolean((file.meta as Record<string, unknown>)?.isLowResolution);
		this.imagesById.set(file.id, {
			id: file.id,
			previewUrl,
			uploading: true,
			isLowResolution,
			file: attachedFile,
		});
		this.idsByPreviewUrl.set(previewUrl, file.id);
		this.emit();
	};

	private handleFileRemoved = (file: UppyFile<UploadMeta, UploadBody>): void => {
		this.deleteImage(file.id);
		this.emit();
	};

	private handleUploadProgress = (
		file: UppyFile<UploadMeta, UploadBody> | undefined,
		progress: { bytesUploaded: number; bytesTotal: number | null },
	): void => {
		if (!file) return;
		const image = this.imagesById.get(file.id);
		if (!image) return;
		const pct = progress.bytesTotal
			? Math.round((progress.bytesUploaded / progress.bytesTotal) * 100)
			: undefined;
		this.imagesById.set(file.id, { ...image, uploadProgress: pct });
		this.emit();
	};

	private handleUploadSuccess = (
		file: UppyFile<UploadMeta, UploadBody> | undefined,
		response: NonNullable<UppyFile<UploadMeta, UploadBody>['response']>,
	): void => {
		if (!file) {
			return;
		}
		const image = this.imagesById.get(file.id);
		if (!image) {
			return;
		}
		const ossUrl =
			this.objectUrlsById.get(file.id) ??
			response.uploadURL ??
			(typeof response.body?.location === 'string' ? response.body.location : undefined);
		this.imagesById.set(file.id, {
			...image,
			ossUrl,
			uploading: false,
			uploadProgress: undefined,
			error: undefined,
		});
		this.emit();
	};

	private handleUploadError = (
		file: UppyFile<UploadMeta, UploadBody> | undefined,
		error: { name?: string; message?: string },
	): void => {
		if (file) {
			this.markUploadError(file.id, uploadErrorMessage(error));
		}
	};

	private handleError = (
		error: { name?: string; message?: string },
		file?: UppyFile<UploadMeta, UploadBody>,
	): void => {
		if (file) {
			this.markUploadError(file.id, uploadErrorMessage(error));
		}
	};

	private handleRestrictionFailed = (
		file: UppyFile<UploadMeta, UploadBody> | undefined,
		error: Error,
	): void => {
		if (file) {
			this.rejectedFiles = [{
				file: toAttachedFile(file),
				reason: 'restriction_failed',
				message: error.message,
			}];
			this.emit();
		}
		this.logger.warn(error.message);
	};

	private markUploadError(id: string, message: string): void {
		const image = this.imagesById.get(id);
		if (!image) {
			return;
		}
		this.imagesById.set(id, {
			...image,
			uploading: false,
			uploadProgress: undefined,
			error: message,
		});
		this.emit();
	}

	private deleteImage(id: string): void {
		const image = this.imagesById.get(id);
		if (!image) {
			return;
		}
		this.revokeObjectURL(image.previewUrl);
		this.idsByPreviewUrl.delete(image.previewUrl);
		this.imagesById.delete(id);
		this.objectUrlsById.delete(id);
	}

	private emit(): void {
		const snapshot = this.getSnapshot();
		for (const listener of this.listeners) {
			listener(snapshot);
		}
	}
}

export async function uploadImageAttachment(file: File, options: UploadImageOptions & Pick<ImageUploadControllerOptions, 'uploadImpl'> = {}): Promise<string> {
	return new Promise((resolve, reject) => {
		const controller = new ImageUploadController({
			...options,
			enableCompression: false,
		});
		const finish = (callback: () => void) => {
			unsubscribe();
			controller.destroy();
			callback();
		};
		const unsubscribe = controller.subscribe((snapshot) => {
			const image = snapshot.images[0];
			if (image?.ossUrl) {
				finish(() => resolve(image.ossUrl as string));
			} else if (image?.error) {
				finish(() => reject(new Error(image.error)));
			}
		});
		controller.addFiles([file]);
		// Check synchronously for immediate rejections (size/type validation).
		const { rejectedFiles } = controller.getSnapshot();
		if (rejectedFiles.length > 0) {
			finish(() => reject(new Error(rejectedFiles[0]?.message ?? 'Image upload was rejected')));
		}
	});
}

export function getImageDisplayUrl(url: string, options: ImageDisplayUrlOptions = {}): string {
	if (url.startsWith('blob:') || url.startsWith('data:')) {
		return url;
	}

	const { apiBase = '', proxyPath = '/api/upload/image' } = options;
	return `${apiBase}${proxyPath}?url=${encodeURIComponent(url)}`;
}

async function responseErrorMessage(response: Response, fallback: string): Promise<string> {
	const parsed = await response.json().catch(() => undefined);
	if (parsed && typeof parsed === 'object' && 'detail' in parsed && typeof parsed.detail === 'string') {
		return parsed.detail;
	}
	return fallback;
}

function uploadErrorMessage(error: { name?: string; message?: string }): string {
	if (error.name === 'AbortError') {
		return 'Upload timed out - please try again';
	}
	return error.message || 'Image upload failed';
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function timeoutSignal(parent: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; cleanup: () => void } {
	const controller = new AbortController();
	const abortFromParent = () => controller.abort(parent?.reason);
	const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

	if (parent?.aborted) {
		abortFromParent();
	} else {
		parent?.addEventListener('abort', abortFromParent, { once: true });
	}

	return {
		signal: controller.signal,
		cleanup: () => {
			clearTimeout(timeoutId);
			parent?.removeEventListener('abort', abortFromParent);
		},
	};
}

function createPreviewUrl(file: Blob): string {
	try {
		if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
			return URL.createObjectURL(file);
		}
	} catch {
		// Fall through to a stable synthetic URL for non-browser tests.
	}
	previewId += 1;
	return `attachment-preview:${previewId}`;
}

function revokePreviewUrl(url: string): void {
	try {
		if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
			URL.revokeObjectURL(url);
		}
	} catch {
		// Synthetic or already-revoked URLs need no cleanup.
	}
}

function toAttachedFile(file: UppyFile<UploadMeta, UploadBody>): File {
	if (typeof File !== 'undefined' && file.data instanceof File) {
		return file.data;
	}
	if (typeof File !== 'undefined' && isBlob(file.data)) {
		return new File([file.data], file.name, { type: file.type });
	}
	return file.data as File;
}

function isBlob(value: unknown): value is Blob {
	return typeof Blob !== 'undefined' && value instanceof Blob;
}

function bodySize(body: FormData | Blob): number {
	return isBlob(body) ? body.size : 0;
}

function isBrowserRuntime(): boolean {
	return typeof window !== 'undefined' && typeof document !== 'undefined';
}

async function compressImageFile(file: File): Promise<File> {
	if (!isBrowserRuntime()) return file;
	return new Promise((resolve) => {
		const img = new Image();
		const url = URL.createObjectURL(file);
		img.onload = () => {
			URL.revokeObjectURL(url);
			let { naturalWidth: w, naturalHeight: h } = img;
			const ratio = Math.min(
				IMAGE_COMPRESS_MAX_DIMENSION / w,
				IMAGE_COMPRESS_MAX_DIMENSION / h,
				1,
			);
			w = Math.round(w * ratio);
			h = Math.round(h * ratio);
			const canvas = document.createElement('canvas');
			canvas.width = w;
			canvas.height = h;
			const ctx = canvas.getContext('2d');
			if (!ctx) { resolve(file); return; }
			ctx.drawImage(img, 0, 0, w, h);
			canvas.toBlob(
				(blob) => {
					if (!blob || blob.size >= file.size) { resolve(file); return; }
					resolve(new File([blob], file.name.replace(/\.[^.]+$/, '.jpg'), {
						type: 'image/jpeg',
						lastModified: Date.now(),
					}));
				},
				'image/jpeg',
				IMAGE_COMPRESS_QUALITY,
			);
		};
		img.onerror = () => { URL.revokeObjectURL(url); resolve(file); };
		img.src = url;
	});
}

function measureImageDimensions(url: string): Promise<{ width: number; height: number } | null> {
	if (!isBrowserRuntime()) return Promise.resolve(null);
	return new Promise((resolve) => {
		const img = new Image();
		img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
		img.onerror = () => resolve(null);
		img.src = url;
	});
}
