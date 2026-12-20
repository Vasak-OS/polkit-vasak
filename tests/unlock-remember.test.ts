/**
 * «Recordar» es una elección de UNA operación. Con la ventana residente el
 * componente sigue montado toda la sesión: la marca del disco A no puede
 * colarse al pedido del disco B, o se guardaría la frase de B sin que nadie
 * lo eligiera.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { forgetThemeIcons } from '@vasakgroup/vue-libvasak';
import { mount, type VueWrapper } from '@vue/test-utils';
import UnlockModal from '@/components/UnlockModal.vue';
import { useDialogs } from '@/composables/useDialogs';
import { emit, forgetEverything, putInTheme } from './doubles';

const { polkitAsking, unlockAsking } = useDialogs();
const views: VueWrapper[] = [];

function rememberBox(): HTMLInputElement {
	const box = document.querySelector<HTMLInputElement>('input[type="checkbox"]');
	if (!box) throw new Error('no hay casilla «recordar» a la vista');
	return box;
}

async function settle(view: VueWrapper) {
	await view.vm.$nextTick();
	await view.vm.$nextTick();
}

async function request(view: VueWrapper, id: string, wrongPassphrase: boolean) {
	await emit('unlock-request', { id, name: `Disco ${id}`, wrongPassphrase });
	await settle(view);
}

async function openDialog() {
	const view = mount(UnlockModal, { attachTo: document.body });
	views.push(view);
	await Promise.resolve();
	return view;
}

async function tickRemember(view: VueWrapper) {
	const box = rememberBox();
	box.checked = true;
	box.dispatchEvent(new Event('change', { bubbles: true }));
	await settle(view);
	expect(rememberBox().checked).toBe(true);
}

beforeEach(() => {
	// El estado de `useDialogs` vive en el módulo: si otra prueba dejó a polkit con
	// la ventana, este diálogo no aparece.
	polkitAsking.value = false;
	putInTheme('dialog-password', 'escudo.png');
	putInTheme('drive-harddisk-encrypted', 'disco.png');
});

afterEach(() => {
	for (const view of views.splice(0)) view.unmount();
	unlockAsking.value = false;
	forgetEverything();
	forgetThemeIcons();
});

describe('desbloqueo: «recordar» no pasa de un disco al siguiente', () => {
	test('un pedido de otro disco arranca con «recordar» sin marcar', async () => {
		const view = await openDialog();
		await request(view, 'A', false);
		await tickRemember(view);

		await request(view, 'B', false);

		expect(rememberBox().checked).toBe(false);
	});

	test('un reintento del mismo disco conserva «recordar»', async () => {
		const view = await openDialog();
		await request(view, 'A', false);
		await tickRemember(view);

		await request(view, 'A', true);

		expect(rememberBox().checked).toBe(true);
	});
});
