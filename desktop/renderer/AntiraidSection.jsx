import React, { useCallback, useEffect, useState } from 'react';
import { apiGet, apiPost, apiPut, describeError } from './api.js';
import { ErrorState } from './States.jsx';
import Dialog from './Dialog.jsx';
import { formatDateTime } from './format.js';

const FIELD_ERRORS = {
    joins: 'Порог — от 3 до 100 входов.',
    windowSeconds: 'Окно — от 10 до 600 секунд.',
    autoUnlockMinutes: 'Автоснятие — от 0 до 1440 минут (0 — выключено).',
    'youngKick.days': 'Возраст аккаунта — от 1 до 90 дней.',
    'spam.timeoutMinutes': 'Тайм-аут — от 1 до 1440 минут.',
    alertChannelId: 'Нужен текстовый канал, который существует.'
};

function plural(n, one, few, many) {
    const mod10 = n % 10;
    const mod100 = n % 100;
    if (mod10 === 1 && mod100 !== 11) return one;
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
    return many;
}

function NumberField({ label, value, onChange, min, max, suffix, disabled }) {
    return (
        <label className="field field-inline">
            {label}
            <span className="field-number">
                <input type="number" min={min} max={max} value={value} disabled={disabled}
                    onChange={e => onChange(e.target.value === '' ? '' : Number(e.target.value))} />
                {suffix && <span className="muted small">{suffix}</span>}
            </span>
        </label>
    );
}

/** «Убрать всю волну»: shows how many first, then kicks or bans them in the background */
export function PurgeDialog({ guildId, raid, canKick, canBan, onClose, onStarted, toast }) {
    const [count, setCount] = useState(null);
    const [previewError, setPreviewError] = useState(null);
    const [action, setAction] = useState(canKick ? 'kick' : 'ban');
    const [busy, setBusy] = useState(false);
    useEffect(() => {
        apiGet(`/guilds/${guildId}/antiraid/raids/${raid.id}/preview`)
            .then(data => setCount(data.count))
            .catch(err => setPreviewError(describeError(err)));
    }, [guildId, raid.id]);
    const submit = async () => {
        setBusy(true);
        const result = await apiPost(`/guilds/${guildId}/antiraid/raids/${raid.id}/purge`, { action });
        setBusy(false);
        if (!result.ok) { toast(describeError(result), { tone: 'error' }); return; }
        toast(action === 'ban' ? 'Баним волну — прогресс внизу справа' : 'Кикаем волну — прогресс внизу справа');
        onStarted();
    };
    return (
        <Dialog title="Убрать всю волну" onClose={onClose} onSubmit={count ? submit : undefined}
            submitLabel={count ? (action === 'ban' ? `Забанить ${count}` : `Кикнуть ${count}`) : null} submitTone="danger" busy={busy}>
            {previewError && <p className="error">{previewError}</p>}
            {count === null && !previewError && <p className="muted">Считаем…</p>}
            {count === 0 && <p>Из этой волны никто не ждёт пропуска — убирать некого.</p>}
            {count > 0 && (
                <>
                    <p>
                        Из волны ещё ждут пропуска <strong>{count} {plural(count, 'человек', 'человека', 'человек')}</strong>.
                        Тех, кого модераторы уже пропустили, это не затронет.
                    </p>
                    <div className="radio-row">
                        <label className="check">
                            <input type="radio" name="purge" checked={action === 'kick'} disabled={!canKick} onChange={() => setAction('kick')} />
                            Кикнуть — смогут зайти снова по инвайту
                        </label>
                        <label className="check">
                            <input type="radio" name="purge" checked={action === 'ban'} disabled={!canBan} onChange={() => setAction('ban')} />
                            Забанить — и удалить их сообщения за последний час
                        </label>
                    </div>
                </>
            )}
        </Dialog>
    );
}

/**
 * «Убрать всю волну…» for the queue: anyone who may kick or ban gets it (not only administrators).
 * Takes the newest raid that still has people waiting.
 */
export function WavePurgeButton({ guildId, toast, onDone }) {
    const [info, setInfo] = useState(null);
    const [open, setOpen] = useState(false);
    useEffect(() => {
        let cancelled = false;
        apiGet(`/guilds/${guildId}/antiraid`).then(data => { if (!cancelled) setInfo(data); }).catch(() => {});
        return () => { cancelled = true; };
    }, [guildId]);
    const raid = info?.raids.find(r => r.waiting > 0);
    if (!raid || !(info.canKick || info.canBan)) return null;
    return (
        <>
            <button type="button" className="btn btn-small btn-danger" onClick={() => setOpen(true)}>Убрать всю волну…</button>
            {open && (
                <PurgeDialog guildId={guildId} raid={raid} canKick={info.canKick} canBan={info.canBan} toast={toast}
                    onClose={() => setOpen(false)} onStarted={() => { setOpen(false); onDone?.(); }} />
            )}
        </>
    );
}

function RaidRow({ raid, canPurge, onPurge }) {
    return (
        <li className={`raid-row ${raid.active ? 'is-active' : ''}`}>
            <span className="raid-text">
                <strong>{raid.active ? 'Идёт рейд' : 'Рейд'}</strong>{' '}
                <span className="muted small">
                    {formatDateTime(raid.startedAt)}
                    {raid.endedAt ? ` — ${formatDateTime(raid.endedAt)}` : ''}
                    {' · '}в волне {raid.members} · ждут пропуска {raid.waiting}
                    {raid.lockdownByUs ? ' · Lockdown включён Антирейдом' : ''}
                </span>
            </span>
            {canPurge && raid.waiting > 0 && (
                <button type="button" className="btn btn-small btn-danger" onClick={() => onPurge(raid)}>Убрать всю волну</button>
            )}
        </li>
    );
}

/** Settings → «Антирейд»: the switch, thresholds, young accounts, antispam and recent raids. */
export default function AntiraidSection({ guildId, toast }) {
    const [data, setData] = useState(null);
    const [draft, setDraft] = useState(null);
    const [error, setError] = useState(null);
    const [saveError, setSaveError] = useState(null);
    const [busy, setBusy] = useState(false);
    const [purging, setPurging] = useState(null);

    const load = useCallback(() => {
        apiGet(`/guilds/${guildId}/antiraid`)
            .then(result => { setData(result); setDraft(structuredClone(result.settings)); setError(null); })
            .catch(err => setError(err));
    }, [guildId]);
    useEffect(load, [load]);

    if (error) return <ErrorState what="антирейд" error={error} onRetry={load} />;
    if (!data || !draft) return <p className="muted">Загружаем…</p>;

    const dirty = JSON.stringify(draft) !== JSON.stringify(data.settings);
    const set = (key, value) => setDraft(d => ({ ...d, [key]: value }));
    const setIn = (group, key, value) => setDraft(d => ({ ...d, [group]: { ...d[group], [key]: value } }));
    const off = !draft.enabled;
    const readOnly = !data.canManage;

    const save = async () => {
        setBusy(true);
        setSaveError(null);
        const result = await apiPut(`/guilds/${guildId}/antiraid/settings`, draft);
        setBusy(false);
        if (!result.ok) { setSaveError(FIELD_ERRORS[result.body?.field] || describeError(result)); return; }
        setData(d => ({ ...d, settings: result.data.settings }));
        setDraft(structuredClone(result.data.settings));
        toast('Настройки антирейда сохранены');
    };

    return (
        <div className="settings-form antiraid">
            <p className="muted small">
                Антирейд сам замечает волну входов, закрывает сервер (Lockdown), помечает волну в очереди пропуска
                и останавливает спам. Бустеров, модераторов и ботов он не трогает.
            </p>
            <label className="check check-strong">
                <input type="checkbox" checked={draft.enabled} disabled={readOnly} onChange={e => set('enabled', e.target.checked)} />
                Антирейд включён
            </label>

            <fieldset disabled={readOnly || off} className="settings-group">
                <legend>Волна входов</legend>
                <div className="field-row">
                    <NumberField label="Рейд — это" value={draft.joins} min={3} max={100} suffix="входов" onChange={v => set('joins', v)} />
                    <NumberField label="за" value={draft.windowSeconds} min={10} max={600} suffix="секунд" onChange={v => set('windowSeconds', v)} />
                </div>
                <label className="check">
                    <input type="checkbox" checked={draft.autoLockdown} onChange={e => set('autoLockdown', e.target.checked)} />
                    Сразу включать Lockdown (инвайты на паузу, slowmode в стартовых каналах)
                </label>
                <NumberField label="Снимать Lockdown сам через" value={draft.autoUnlockMinutes} min={0} max={1440}
                    suffix="мин после конца рейда (0 — только вручную)" disabled={!draft.autoLockdown} onChange={v => set('autoUnlockMinutes', v)} />
                <label className="field">
                    Канал оповещений
                    <select value={draft.alertChannelId || ''} onChange={e => set('alertChannelId', e.target.value || null)}>
                        <option value="">— только в приложении —</option>
                        {data.channels.map(channel => <option key={channel.id} value={channel.id}>#{channel.name}</option>)}
                    </select>
                </label>
                <p className="muted small">Рейд кончается, когда 10 минут никто не заходит.</p>
            </fieldset>

            <fieldset disabled={readOnly || off} className="settings-group">
                <legend>Новые аккаунты во время рейда</legend>
                <label className="check">
                    <input type="checkbox" checked={draft.youngKick.enabled} onChange={e => setIn('youngKick', 'enabled', e.target.checked)} />
                    Кикать аккаунты моложе
                </label>
                <NumberField label="Возраст аккаунта меньше" value={draft.youngKick.days} min={1} max={90} suffix="дней"
                    disabled={!draft.youngKick.enabled} onChange={v => setIn('youngKick', 'days', v)} />
                <p className="muted small">Перед киком бот напишет в личку, что сервер временно закрыт.</p>
            </fieldset>

            <fieldset disabled={readOnly || off} className="settings-group">
                <legend>Антиспам</legend>
                <label className="check">
                    <input type="checkbox" checked={draft.spam.enabled} onChange={e => setIn('spam', 'enabled', e.target.checked)} />
                    Удалять спам и давать тайм-аут
                </label>
                <NumberField label="Тайм-аут" value={draft.spam.timeoutMinutes} min={1} max={1440} suffix="мин"
                    disabled={!draft.spam.enabled} onChange={v => setIn('spam', 'timeoutMinutes', v)} />
                <p className="muted small">
                    Спам — это 5 и больше упоминаний в одном сообщении, одно и то же сообщение в 3 каналах за 30 секунд
                    или ссылка-приглашение на другой сервер от того, кто ещё ждёт пропуска.
                </p>
            </fieldset>

            {data.canManage && (
                <div className="save-bar">
                    <button className="btn btn-primary" disabled={!dirty || busy} onClick={save}>{busy ? 'Сохраняем…' : 'Сохранить'}</button>
                    {dirty && <button className="btn btn-quiet" onClick={() => { setDraft(structuredClone(data.settings)); setSaveError(null); }}>Отменить</button>}
                    {saveError && <span className="error">{saveError}</span>}
                </div>
            )}

            <h3>Рейды за 30 дней</h3>
            {data.raids.length === 0
                ? <p className="muted small">Рейдов не было.</p>
                : (
                    <ul className="raid-list">
                        {data.raids.map(raid => (
                            <RaidRow key={raid.id} raid={raid} canPurge={data.canKick || data.canBan} onPurge={setPurging} />
                        ))}
                    </ul>
                )}
            {purging && (
                <PurgeDialog guildId={guildId} raid={purging} canKick={data.canKick} canBan={data.canBan} toast={toast}
                    onClose={() => setPurging(null)} onStarted={() => { setPurging(null); setTimeout(load, 3000); }} />
            )}
        </div>
    );
}
