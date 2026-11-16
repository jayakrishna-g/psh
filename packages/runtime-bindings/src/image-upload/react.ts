import * as React from 'react';

import {
	ImageUploadController,
	LOW_RES_THRESHOLD,
	MAX_CUMULATIVE_IMAGE_SIZE_LABEL,
	MAX_IMAGE_ATTACHMENTS,
	MAX_IMAGE_FILE_SIZE_LABEL,
	type ImageUploadSnapshot,
} from './index.js';

export const MAX_IMAGES = MAX_IMAGE_ATTACHMENTS;
export const MAX_IMAGE_SIZE_LABEL = MAX_IMAGE_FILE_SIZE_LABEL;
export const MAX_CUMULATIVE_SIZE_LABEL = MAX_CUMULATIVE_IMAGE_SIZE_LABEL;
export const LOW_RES_WARNING_THRESHOLD = LOW_RES_THRESHOLD;
export type { AttachedImage, ImageUploadRejectedFile } from './index.js';

const EMPTY_SNAPSHOT: ImageUploadSnapshot = {
	images: [],
	ossUrls: [],
	isUploading: false,
	hasUploadError: false,
	rejectedFiles: [],
};

export function useImageUpload(apiBase = '') {
	const controllerRef = React.useRef<ImageUploadController | null>(null);
	const [snapshot, setSnapshot] = React.useState<ImageUploadSnapshot>(EMPTY_SNAPSHOT);

	React.useEffect(() => {
		controllerRef.current?.setOptions({ apiBase });
	}, [apiBase]);

	React.useEffect(() => {
		const controller = new ImageUploadController({ apiBase });
		controllerRef.current = controller;
		const unsubscribe = controller.subscribe(setSnapshot);
		return () => {
			unsubscribe();
			controller.destroy();
			if (controllerRef.current === controller) {
				controllerRef.current = null;
			}
		};
	}, []);

	const addFiles = React.useCallback((files: FileList | File[]) => {
		controllerRef.current?.addFiles(files);
	}, []);

	const removeImage = React.useCallback((previewUrl: string) => {
		controllerRef.current?.removeImage(previewUrl);
	}, []);

	const clearImages = React.useCallback(() => {
		controllerRef.current?.clearImages();
	}, []);

	const clearRejectedFiles = React.useCallback(() => {
		controllerRef.current?.clearRejectedFiles();
	}, []);

	const getSnapshot = React.useCallback(
		() => controllerRef.current?.getSnapshot() ?? EMPTY_SNAPSHOT,
		[],
	);

	return {
		images: snapshot.images,
		addFiles,
		removeImage,
		clearImages,
		getSnapshot,
		ossUrls: snapshot.ossUrls,
		isUploading: snapshot.isUploading,
		hasUploadError: snapshot.hasUploadError,
		rejectedFiles: snapshot.rejectedFiles,
		clearRejectedFiles,
	};
}
