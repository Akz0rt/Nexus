import React, { useEffect, useState } from 'react';
import { apiDelete, apiGet, apiPost, apiPut, describeError } from './api.js';
import { ErrorState } from './States.jsx';
import { ROLE_PROBLEMS } from './format.js';
import Dialog from './Dialog.jsx';

const SAVE_ERRORS = {
    invalid_name: 'Введите название игры (до 50 символов).',
    invalid_description: 'Описание — до 150 символов.',
    invalid_aliases: 'Другие названия — до 10 штук, каждое до 30 символов.',
    invalid_emoji: 'Эмодзи: обычный смайлик или эмодзи этого сервера в виде <:имя:id>.',
    invalid_cooldown: 'Пауза — от 1 до 1440 минут.',
    role_taken: 'Эта роль уже привязана к другой игре.',
    role_dangerous: 'Роль даёт модераторские права — её нельзя выдавать самому себе.',
    channel_not_found: 'Выберите текстовый канал.',
    bot_cannot_channel: 'Бот не может писать в этот канал.',
    no_games: 'Сначала добавьте хотя бы одну игру.'
};

export const GAME_PROBLEMS = {
    role_not_found: 'роль удалена в Discord',
    bot_cannot_role: 'бот не может выдавать роль — она выше роли бота',
    role_dangerous: 'роль даёт модераторские права',
    ping_blocked: 'пинг не дойдёт: включите у роли «Разрешить всем упоминать эту роль» или дайте боту право «Упоминание @everyone, @here и всех ролей»'
};

const roleColor = color => (!color || color === '#000000' ? 'var(--muted)' : color);

function RoleIcon({ role, size = 24 }) {
    if (role?.iconURL) return <img src={role.iconURL} alt="" width={size} height={size} style={{ borderRadius: 4, flex: 'none' }} />;
    return <span className="role-dot" style={{ '--role': roleColor(role?.color), flex: 'none' }} aria-hidden="true" />;
}

/** Game roles have no names, so a role is shown by its icon, colour and position */
function roleText(role) {
    return role.name ? role.name : `роль без названия · позиция ${role.position}`;
}

function GameDialog({ guildId, game, roles, games, onClose, toast }) {
    const [roleId, setRoleId] = useState(game?.role?.id || '');
    const [name, setName] = useState(game?.name || '');
    const [emoji, setEmoji] = useState(game?.emoji || '');
    const [description, setDescription] = useState(game?.description || '');
    const [aliases, setAliases] = useState((game?.aliases || []).join(', '));
    const [cooldown, setCooldown] = useState(String(game?.cooldownMinutes ?? 20));
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(null);
    const nameOf = id => games.find(g => g.id === id)?.name;

    const submit = async () => {
        setBusy(true);
        const body = { roleId, name, emoji, description, aliases, cooldownMinutes: Number(cooldown) };
        const result = game
            ? await apiPut(`/guilds/${guildId}/roles/games/${game.id}`, body)
            : await apiPost(`/guilds/${guildId}/roles/games`, body);
        setBusy(false);
        if (!result.ok) {
            setError(SAVE_ERRORS[result.error] || ROLE_PROBLEMS[result.error] || describeError(result));
            return;
        }
        toast(game ? 'Игра сохранена' : 'Игра добавлена');
        onClose();
    };

    return (
        <Dialog title={game ? `Изменить «${game.name}»` : 'Новая игра'} onClose={onClose} onSubmit={submit} busy={busy}
            submitLabel={game ? 'Сохранить' : 'Добавить'} wide>
            <div className="settings-grid">
                <label className="field">
                    Название игры
                    <input autoFocus value={name} maxLength={50} placeholder="Valorant" onChange={e => setName(e.target.value)} />
                </label>
                <label className="field">
                    Эмодзи (необязательно)
                    <input value={emoji} maxLength={64} placeholder="🎯 или <:val:123…>" onChange={e => setEmoji(e.target.value)} />
                </label>
            </div>
            <label className="field">
                Описание (необязательно)
                <input value={description} maxLength={150} placeholder="Ранкед и анрейтед, 5×5" onChange={e => setDescription(e.target.value)} />
            </label>
            <label className="field">
                Другие названия (необязательно)
                <input value={aliases} maxLength={340} placeholder="кс, контра, cs2" onChange={e => setAliases(e.target.value)} />
                <span className="muted small">Через запятую. По ним игру найдут в /play и в выборе игр.</span>
            </label>
            <label className="field">
                Пауза между пингами, минут
                <input type="number" min={1} max={1440} value={cooldown} onChange={e => setCooldown(e.target.value)} style={{ maxWidth: 140 }} />
            </label>
            <h3>Роль игры</h3>
            {roles.length === 0 && <p className="muted">Нет подходящих ролей: роль должна быть ниже вашей роли и роли бота и без модераторских прав.</p>}
            <ul className="check-list role-checks">
                {roles.map(role => {
                    const taken = role.takenBy && role.takenBy !== game?.id;
                    return (
                        <li key={role.id}>
                            <label className="check" style={{ display: 'flex', alignItems: 'center', gap: 8, opacity: taken ? 0.5 : 1 }}>
                                <input type="radio" name="game-role" checked={roleId === role.id} disabled={taken} onChange={() => setRoleId(role.id)} />
                                <RoleIcon role={role} />
                                <span>{roleText(role)}</span>
                                {taken && <span className="muted small">· уже «{nameOf(role.takenBy)}»</span>}
                            </label>
                        </li>
                    );
                })}
            </ul>
            {error && <p className="error">{error}</p>}
        </Dialog>
    );
}

function ShowcaseBlock({ guildId, data, toast, onChanged }) {
    const [channelId, setChannelId] = useState(data.showcase.channelId || data.channels[0]?.id || '');
    const [busy, setBusy] = useState(false);
    const { showcase } = data;

    const publish = async () => {
        setBusy(true);
        const result = await apiPut(`/guilds/${guildId}/roles/games/showcase`, { channelId });
        setBusy(false);
        if (!result.ok) {
            toast(SAVE_ERRORS[result.error] || describeError(result), { tone: 'error' });
            return;
        }
        toast('Витрина в Discord обновлена');
        onChanged();
    };

    return (
        <div className="preset">
            <div className="preset-head">
                <strong>Витрина в Discord</strong>
            </div>
            <p className="muted small">
                {showcase.state === 'published' && <>Опубликована в #{showcase.channelName} · <a href={showcase.messageUrl} target="_blank" rel="noreferrer">открыть</a> · обновляется сама при изменении игр</>}
                {showcase.state === 'missing' && <>Сообщение витрины удалено — опубликуйте заново.</>}
                {showcase.state === 'none' && <>Ещё не опубликована. Это сообщение с кнопкой «Выбрать игры» — участники сами берут роли игр.</>}
            </p>
            <div className="toolbar">
                <select value={channelId} onChange={e => setChannelId(e.target.value)} aria-label="Канал витрины">
                    {data.channels.map(c => <option key={c.id} value={c.id}>{c.category ? `${c.category} · ` : ''}#{c.name}</option>)}
                </select>
                <button className="btn btn-primary" disabled={busy || !channelId || data.items.length === 0} onClick={publish}>
                    {showcase.state === 'published' ? 'Обновить' : 'Опубликовать'}
                </button>
            </div>
        </div>
    );
}

/** «Игры» on the Roles screen: nameless game roles get a name, emoji and /play cooldown. */
export default function GamesTab({ guildId, revision, toast }) {
    const [data, setData] = useState(null);
    const [error, setError] = useState(null);
    const [retry, setRetry] = useState(0);
    const [dialog, setDialog] = useState(null); // { game|null }
    const [removing, setRemoving] = useState(null);
    const reload = () => setRetry(n => n + 1);

    useEffect(() => {
        let cancelled = false;
        apiGet(`/guilds/${guildId}/roles/games`)
            .then(result => { if (!cancelled) { setData(result); setError(null); } })
            .catch(err => { if (!cancelled) setError(err); });
        return () => { cancelled = true; };
    }, [guildId, revision, retry]);

    const move = async (index, delta) => {
        const ids = data.items.map(g => g.id);
        const [id] = ids.splice(index, 1);
        ids.splice(index + delta, 0, id);
        const result = await apiPut(`/guilds/${guildId}/roles/games/order`, { ids });
        if (!result.ok) toast(describeError(result), { tone: 'error' });
        reload();
    };

    const remove = async () => {
        const result = await apiDelete(`/guilds/${guildId}/roles/games/${removing.id}`);
        toast(result.ok ? 'Игра удалена' : describeError(result), result.ok ? {} : { tone: 'error' });
        setRemoving(null);
        reload();
    };

    const items = data?.items || [];
    return (
        <>
            <div className="toolbar">
                <button className="btn btn-primary" disabled={!data} onClick={() => setDialog({ game: null })}>Добавить игру</button>
                <span className="muted small hint">Роли игр без названия: здесь задаётся, какая это игра. Участники зовут друг друга командой /play.</span>
            </div>
            {error && <ErrorState what="игры" error={error} onRetry={reload} />}
            {data && <ShowcaseBlock key={`${data.showcase.state}-${data.showcase.channelId}`} guildId={guildId} data={data} toast={toast} onChanged={reload} />}
            {data && items.length === 0 && (
                <div className="empty"><h2>Игр пока нет</h2><p>Добавьте игру и выберите её роль — по иконке. Потом опубликуйте витрину.</p></div>
            )}
            <ul className="presets">
                {items.map((game, index) => (
                    <li key={game.id} className="preset">
                        <div className="preset-head">
                            <RoleIcon role={game.role} />
                            <strong className="game-name">{game.emoji && !game.emoji.startsWith('<') ? `${game.emoji} ` : ''}{game.name}</strong>
                        </div>
                        <p className="muted small">
                            {game.description ? `${game.description} · ` : ''}пауза {game.cooldownMinutes} мин
                            {game.role && <> · у {game.role.memberCount} участников</>}
                        </p>
                        {game.problems.map(problem => <p key={problem} className="error small">{GAME_PROBLEMS[problem] || problem}</p>)}
                        <div className="game-actions">
                            <button className="btn btn-quiet" disabled={index === 0} onClick={() => move(index, -1)} aria-label={`Поднять «${game.name}»`}>↑</button>
                            <button className="btn btn-quiet" disabled={index === items.length - 1} onClick={() => move(index, 1)} aria-label={`Опустить «${game.name}»`}>↓</button>
                            <span className="game-actions-gap" />
                            <button className="btn btn-quiet" onClick={() => setDialog({ game })}>Изменить</button>
                            <button className="btn btn-quiet" onClick={() => setRemoving(game)}>Удалить</button>
                        </div>
                    </li>
                ))}
            </ul>
            {dialog && data && (
                <GameDialog guildId={guildId} game={dialog.game} roles={data.roles} games={items}
                    onClose={() => { setDialog(null); reload(); }} toast={toast} />
            )}
            {removing && (
                <Dialog title={`Удалить игру «${removing.name}»?`} onClose={() => setRemoving(null)} onSubmit={remove} submitLabel="Удалить" submitTone="danger">
                    <p className="muted">Бот забудет описание игры, она пропадёт из витрины и /play. Роль и участники с ней останутся.</p>
                </Dialog>
            )}
        </>
    );
}
