<script setup lang="ts">
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { useI18n } from '@vasakgroup/tauri-plugin-i18n';
import {
	ActionButton,
	FormGroup,
	PasswordField,
	SectionHeading,
	ThemeIcon,
	WindowFrame,
} from '@vasakgroup/vue-libvasak';
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue';
import { useDialogs } from '@/composables/useDialogs';

interface PolkitRequest {
	message: string;
	cookie: string;
}

interface PolkitResult {
	success: boolean;
	cookie: string;
	message?: string;
	// Un fallo con `retry` mantiene el diálogo abierto para otro intento; sin él
	// (intentos agotados) se cierra, porque la sesión de polkit ya terminó y
	// seguir pidiendo mandaría la contraseña a una cookie muerta (#40).
	retry?: boolean;
}

const { t } = useI18n();
// La ventana es una sola y ahora hay otro diálogo compartiéndola. Ver
// `visibleDialog`.
const { active, polkitAsking } = useDialogs();

const visible = computed(() => active.value === 'polkit');
const message = ref('');
const cookie = ref('');
const password = ref('');
const error = ref('');
const loading = ref(false);
const shaking = ref(false);
const inputRef = ref<InstanceType<typeof PasswordField> | null>(null);

let unlistenRequest: UnlistenFn | null = null;
let unlistenResult: UnlistenFn | null = null;
let unlistenCancel: UnlistenFn | null = null;

async function submit() {
	if (!password.value || !cookie.value || loading.value) return;

	loading.value = true;
	error.value = '';
	await invoke('submit_password', {
		password: password.value,
		cookie: cookie.value,
	}).catch(() => {
		// Lo que rechaza el backend es interno y viene sin traducir: se muestra lo nuestro.
		error.value = t('polkit.sendError');
		loading.value = false;
	});
}

/**
 * Escape cancela, pero sólo si este diálogo es el que se ve.
 *
 * Los dos diálogos escuchan el mismo `document`, y abrir un disco interno los
 * deja vivos a la vez: sin mirar quién está a la vista, un Escape sobre el de
 * polkit cancelaba también el desbloqueo que esperaba debajo. El
 * `preventDefault` es para que la tecla no haga además lo suyo en el campo, y
 * es también la marca de que alguien ya la atendió: el que la recibe segundo
 * no puede fiarse de `visible`, porque el primero ya cambió quién se ve al
 * cancelar, en el mismo despacho del evento.
 */
function onKeydown(e: KeyboardEvent) {
	if (e.key !== 'Escape' || e.defaultPrevented || !visible.value) return;
	e.preventDefault();
	void cancel();
}

async function cancel() {
	if (!cookie.value) return;
	polkitAsking.value = false;
	password.value = '';
	error.value = '';
	loading.value = false;
	await invoke('cancel_pending', { cookie: cookie.value }).catch(() => {});
}

function triggerShake() {
	shaking.value = true;
	setTimeout(() => {
		shaking.value = false;
	}, 500);
}

// Lo que hace aparecer el diálogo con un pedido, venga del evento o de la
// pregunta al montar.
function applyRequest(payload: PolkitRequest) {
	message.value = payload.message;
	cookie.value = payload.cookie;
	password.value = '';
	error.value = '';
	loading.value = false;
	polkitAsking.value = true;
	nextTick(() => inputRef.value?.focus());
}

onMounted(async () => {
	document.addEventListener('keydown', onKeydown);

	// Qué del pedido que trae `polkit_pending` al montar ya quedó viejo. Un
	// pedido nuevo supera a cualquiera (gana el último), así que lo tapa entero;
	// un cancel o un resultado sólo invalidan su propia cookie, para no tirar el
	// pedido activo cuando lo que se canceló fue otro que estaba en cola.
	let requestRecibido = false;
	const cookiesInvalidadas = new Set<string>();

	unlistenRequest = await listen<PolkitRequest>('polkit-request', (event) => {
		requestRecibido = true;
		applyRequest(event.payload);
	});

	// Sólo lo del pedido a la vista: otro que termina o se cancela no lo toca.
	unlistenCancel = await listen<{ cookie: string }>('polkit-cancel', (event) => {
		cookiesInvalidadas.add(event.payload.cookie);
		if (event.payload.cookie !== cookie.value) return;
		polkitAsking.value = false;
		password.value = '';
	});

	unlistenResult = await listen<PolkitResult>('polkit-result', (event) => {
		// Sólo un resultado terminal (éxito o intentos agotados) invalida la
		// cookie; un reintento deja el pedido vivo, así que su snapshot pendiente
		// tiene que seguir restaurando el diálogo.
		if (!event.payload.retry) cookiesInvalidadas.add(event.payload.cookie);
		if (event.payload.cookie !== cookie.value) return;
		if (event.payload.success) {
			polkitAsking.value = false;
			// Soltar la contraseña en claro del estado del componente. Antes la
			// liberaba, de rebote, matar el proceso de WebKit al esconder; con esa
			// optimización apagada (`surface_lifecycle::TERMINATE_WHILE_HIDDEN`) el
			// componente sigue montado toda la sesión, así que hay que limpiarla acá,
			// como ya se hace al reintentar, cancelar y agotar intentos. (No garantiza
			// borrar el heap de JS; sí suelta la referencia viva.)
			password.value = '';
		} else if (event.payload.retry) {
			// Contraseña equivocada pero quedan intentos: se queda abierto, muestra
			// el error y vuelve a enfocar para probar de nuevo.
			error.value = event.payload.message || t('polkit.wrongPassword');
			password.value = '';
			loading.value = false;
			triggerShake();
			nextTick(() => inputRef.value?.focus());
		} else {
			// Intentos agotados (o un fallo irrecuperable): se cierra. La acción
			// quedó denegada; quien la pidió la vuelve a pedir si hace falta.
			polkitAsking.value = false;
			password.value = '';
			error.value = '';
			loading.value = false;
		}
	});

	// Al montar —incluido tras recargar el webview, cuando su proceso se repuso—
	// se pregunta si hay un pedido en curso: el `polkit-request` que lo traía se
	// perdió en la recarga.
	const pendiente = await invoke<PolkitRequest | null>('polkit_pending');
	if (pendiente && !requestRecibido && !cookiesInvalidadas.has(pendiente.cookie)) {
		applyRequest(pendiente);
	}
});

onUnmounted(() => {
	document.removeEventListener('keydown', onKeydown);
	unlistenRequest?.();
	unlistenResult?.();
	unlistenCancel?.();
});
</script>

<template>
  <Transition name="dialog">
    <!-- El marco es el compartido: este diálogo aparece encima de cualquier
         cosa, así que es donde más se nota si el borde o la esquina no son los
         mismos que los del resto del escritorio. `hide-bar` porque no lleva
         barra: no se minimiza ni se cierra desde un botón, se responde. -->
    <WindowFrame
      v-if="visible"
      hide-bar
      :class="shaking ? 'animate-shake' : ''"
    >
      <!-- El contenedor es lo que deja al diálogo adaptarse al ancho que le
           den sin preguntarle a la pantalla (WebKitGTK no avisa de `resize`).
           Desde 24rem —la ventana mide 400— es lo de siempre: el icono a la
           izquierda, el mensaje recortado y los botones a la derecha. Más
           angosto va una columna por vez, como en un teléfono: el icono
           arriba, el mensaje entero, los botones uno debajo del otro, y lo que
           no entre en el alto se desplaza en vez de cortarse. -->
      <div class="@container flex min-h-0 min-w-0 flex-1">
        <div class="flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-y-auto p-5 @[24rem]:flex-row @[24rem]:overflow-visible">
          <ThemeIcon name="dialog-password" :size="80" class="self-start" />

          <div class="flex flex-col gap-3 min-w-0 flex-1">
            <SectionHeading :title="t('polkit.title')" as="h2" />

            <!-- El mensaje lo escribe la acción de polkit que pidió permiso, y hay
                 algunas largas: la de limpiar paquetes huérfanos lleva el comando
                 entero adentro. Antes desbordaba y aparecía una barra de
                 desplazamiento dentro de un diálogo modal, que además tapaba los
                 botones.
                 En el ancho de la ventana el texto se recorta con puntos
                 suspensivos en la cantidad de renglones que siempre entra, y el
                 texto completo queda en el `title`. Más angosto, donde va una
                 columna por vez, se muestra entero: ahí recortar dejaba el
                 comando a media línea, y lo que no entra se desplaza. -->
            <p class="text-sm text-tx-main leading-snug break-words @[24rem]:line-clamp-6" :title="message">{{ message }}</p>

            <form
              class="flex flex-col gap-2"
              @submit.prevent="submit"
            >
              <!-- `FormGroup` ata el error al campo (`aria-describedby`) y lo
                   anuncia al aparecer: sin eso, escribir mal la contraseña no le
                   dice nada a quien no mira la pantalla. Va sin etiqueta visible;
                   el nombre del campo lo da `ariaLabel`. -->
              <FormGroup label="" :error="error" v-slot="{ id, describedBy, invalid }">
                <PasswordField
                  :id="id"
                  ref="inputRef"
                  v-model="password"
                  :ariaLabel="t('polkit.password')"
                  :placeholder="t('polkit.password')"
                  autocomplete="current-password"
                  :invalid="invalid"
                  :describedBy="describedBy"
                />
              </FormGroup>

              <!-- Cancelar va primero y es `type="button"`: Enter en el campo
                   envía con el primer botón de envío del formulario, y si
                   Cancelar lo fuera, Enter cancelaría. -->
              <div class="flex flex-col gap-2 pt-1 @[24rem]:flex-row @[24rem]:flex-wrap @[24rem]:justify-end">
                <ActionButton
                  variant="secondary"
                  custom-class="w-full shrink-0 @[24rem]:w-auto"
                  :label="t('polkit.cancel')"
                  @click="cancel"
                />

                <ActionButton
                  type="submit"
                  custom-class="w-full shrink-0 @[24rem]:w-auto"
                  :label="loading ? t('polkit.checking') : t('polkit.accept')"
                  :loading="loading"
                  :disabled="!password"
                />
              </div>
            </form>
          </div>
        </div>
      </div>
    </WindowFrame>
  </Transition>
</template>
