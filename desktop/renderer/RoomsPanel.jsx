import React, { useEffect, useState } from 'react';
import { apiGet, apiPost, apiPut, describeError } from './api.js';
import { timeAgo } from './format.js';
import Dialog from './Dialog.jsx';

const ERRORS = {
    category_not_found: 'Такой категории больше нет — выберите другую.',
    channel_not_found: 'Канал не найден — выберите текстовый канал.',
    bot_cannot_channel: 'Бот не может писать в этот канал.',
    room_not_found: 'Этой комнаты уже нет.',
    forbidden: 'Нужно право «Управлять каналами».'
};
const errorText = result => ERRORS[result.error] || describeError(result);

/**
 * «Приватные комнаты» beside the voice board: on/off, the category the rooms go to, the card
 * with the buttons in Discord, and the rooms open right now.
 */
export default function RoomsPanel({ guildId, revision, voiceRevision, toast }) {
    const [data, setData] = useState(null);
    const [reload, setReload] = useState(0);
    const [cardChannel, setCardChannel] = useState('');
    const [busy, setBusy] = useState(false);
    const [closing, setClosing] = useState(null);

    useEffect(() => {
        let cancelled = false;
        apiGet(`/guilds/${guildId}/rooms`)
            .then(next => {
                if (cancelled) return;
                setData(next);
                setCardChannel(current => current || next.card.channelId || next.channels[0]?.id || '');
            })
            .catch(() => { if (!cancelled) setData(current => current || { failed: true }); });
        return () => { cancelled = true; };
    }, [guildId, revision, voiceRevision, reload]);

    if (!data) return <aside className="rooms-panel"><h2>Приватные комнаты</h2><p className="muted small">Загружаем…</p></aside>;
    if (data.failed) return <aside className="rooms-panel"><h2>Приватные комнаты</h2><p className="muted small">Не загрузилось.</p></aside>;

    const { settings, canManage } = data;
    const save = async patch => {
        setBusy(true);
        const result = await apiPut(`/guilds/${guildId}/rooms/settings`, { ...settings, ...patch });
        setBusy(false);
        if (!result.ok) { toast(errorText(result), { tone: 'error' }); return; }
        toast(result.settings.enabled ? 'Приватные комнаты включены' : 'Приватные комнаты выключены');
        setReload(n => n + 1);
    };
    const publish = async () => {
        setBusy(true);
        const result = await apiPut(`/guilds/${guildId}/rooms/card`, { channelId: cardChannel });
        setBusy(false);
        if (!result.ok) { toast(errorText(result), { tone: 'error' }); return; }
        toast('Карточка в Discord обновлена');
        setReload(n => n + 1);
    };
    const close = async room => {
        const result = await apiPost(`/guilds/${guildId}/rooms/${room.id}/close`);
        setClosing(null);
        if (!result.ok) { toast(errorText(result), { tone: 'error' }); return; }
        toast(`Комната «${room.name}» закрыта`);
        setReload(n => n + 1);
    };

    return (
        <aside className="rooms-panel" aria-label="Приватные комнаты">
            <h2>Приватные комнаты</h2>
            <label className="check small">
                <input type="checkbox" checked={settings.enabled} disabled={!canManage || busy || (!settings.enabled && !settings.categoryId)}
                    onChange={e => save({ enabled: e.target.checked })} />
                Включены
            </label>
            <label className="field small">
                <span className="muted">Категория для комнат</span>
                <select value={settings.categoryId || ''} disabled={!canManage || busy} onChange={e => save({ categoryId: e.target.value || null })}>
                    <option value="">— не выбрана —</option>
                    {data.categories.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
            </label>
            {!settings.categoryId && <p className="muted small">Сначала выберите категорию — туда бот будет добавлять комнаты.</p>}

            <div className="rooms-card">
                <p className="muted small">
                    {data.card.state === 'published' && <>Карточка в #{data.card.channelName} · <a href={data.card.messageUrl} target="_blank" rel="noreferrer">открыть</a></>}
                    {data.card.state === 'missing' && <>Сообщение карточки удалено — опубликуйте заново.</>}
                    {data.card.state === 'none' && <>Карточка с кнопками «Создать комнату» и «Войти по коду» ещё не опубликована.</>}
                </p>
                <select value={cardChannel} disabled={!canManage || busy} onChange={e => setCardChannel(e.target.value)} aria-label="Канал карточки">
                    {data.channels.map(c => <option key={c.id} value={c.id}>{c.category ? `${c.category} · ` : ''}#{c.name}</option>)}
                </select>
                <button className="btn btn-small" disabled={!canManage || busy || !cardChannel} onClick={publish}>
                    {data.card.state === 'published' ? 'Обновить карточку' : 'Опубликовать карточку'}
                </button>
            </div>

            <h3 className="muted small">Открыты сейчас</h3>
            {data.rooms.length === 0 && <p className="muted small">Нет открытых комнат.</p>}
            <ul>
                {data.rooms.map(room => (
                    <li key={room.id} className="room-row">
                        <div className="room-text">
                            <strong>{room.name}</strong>
                            <span className="muted small">{room.ownerName || 'хозяин ушёл'} · внутри {room.inside} · доступ {room.accessCount} · {timeAgo(room.createdAt)}</span>
                        </div>
                        {canManage && <button className="btn btn-small" onClick={() => setClosing(room)}>Закрыть</button>}
                    </li>
                ))}
            </ul>
            {closing && (
                <Dialog title={`Закрыть «${closing.name}»?`} submitLabel="Закрыть" submitTone="danger"
                    onClose={() => setClosing(null)} onSubmit={() => close(closing)}>
                    <p className="muted small">Канал удалится, все, кто внутри, вылетят из голоса.</p>
                </Dialog>
            )}
        </aside>
    );
}
