import { sveltekit } from '@sveltejs/kit/vite';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';
import kitConfig from './kit.config.js';

export default defineConfig({
	plugins: [tailwindcss(), sveltekit(kitConfig)],
	build: {
		target: 'es2022'
	}
});
