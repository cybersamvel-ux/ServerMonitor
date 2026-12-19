import { confirmAction } from '@/components/ui';
import { LockoutError } from '@/lib/access-guard';
import { tr } from '@/lib/i18n';

/**
 * Runs a change that may shut the app out. When it would, says so and offers to make it with
 * SSH left open. `null`: the user thought better of it.
 */
export async function offerKeepSsh<T>(work: (keepSsh: boolean) => Promise<T>): Promise<T | null> {
  try {
    return await work(false);
  } catch (e) {
    if (!(e instanceof LockoutError) || !e.canKeep) throw e;
    const yes = await confirmAction(
      tr('Так вы потеряете доступ', 'You would lose access'),
      `${e.message}\n\n${tr(
        'Можно выполнить то же самое, но отдельным правилом оставить SSH открытым.',
        'The same can be done with a separate rule that leaves SSH open.',
      )}`,
      tr('Оставить SSH открытым', 'Leave SSH open'),
      false,
    );
    return yes ? work(true) : null;
  }
}
