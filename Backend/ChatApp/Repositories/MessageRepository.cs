using ChatApp.Common;
using ChatApp.Data;
using ChatApp.Models.DTOs;
using ChatApp.Models.Entities;
using ChatApp.Repositories.Interfaces;
using Microsoft.EntityFrameworkCore;

namespace ChatApp.Repositories;

public sealed class MessageRepository(AppDbContext dbContext) : IMessageRepository
{
    public void Add(Message message) => dbContext.Messages.Add(message);

    public async Task<IReadOnlyList<MessageResponse>> GetConversationPageAsync(
        Guid userId, Guid otherUserId, MessageCursor? before, int take, CancellationToken cancellationToken)
    {
        var query = dbContext.Messages.AsNoTracking()
            .Where(m => (m.SenderId == userId && m.ReceiverId == otherUserId)
                        || (m.SenderId == otherUserId && m.ReceiverId == userId));

        if (before is { } cursor)
        {
            // Row-value comparison: (created_at, id) < (@createdAt, @id)
            query = query.Where(m => EF.Functions.LessThan(
                ValueTuple.Create(m.CreatedAt, m.Id),
                ValueTuple.Create(cursor.CreatedAt, cursor.Id)));
        }

        return await query
            .OrderByDescending(m => m.CreatedAt)
            .ThenByDescending(m => m.Id)
            .Take(take)
            .Select(m => new MessageResponse(m.Id, m.SenderId, m.ReceiverId, m.Text, m.ImageUrl, m.CreatedAt))
            .ToListAsync(cancellationToken);
    }

    public async Task<IReadOnlyList<ConversationSummary>> GetConversationsAsync(
        Guid userId, DateTime? lastMessageBefore, int take, CancellationToken cancellationToken)
    {
        var conversations = PartnersQuery(userId);

        if (lastMessageBefore is { } before)
            conversations = conversations.Where(c => c.LastMessageAt < before);

        var rows = await conversations
            .OrderByDescending(c => c.LastMessageAt)
            .ThenBy(c => c.PartnerId)
            .Take(take)
            .ToListAsync(cancellationToken);

        return rows.ConvertAll(r => new ConversationSummary(r.PartnerId, r.LastMessageAt));
    }

    public async Task<IReadOnlyList<Guid>> GetConversationPartnerIdsAsync(
        Guid userId, int max, CancellationToken cancellationToken) =>
        await PartnersQuery(userId)
            .OrderByDescending(c => c.LastMessageAt)
            .Take(max)
            .Select(c => c.PartnerId)
            .ToListAsync(cancellationToken);

    private IQueryable<PartnerRow> PartnersQuery(Guid userId) =>
        dbContext.Messages.AsNoTracking()
            .Where(m => m.SenderId == userId || m.ReceiverId == userId)
            .GroupBy(m => m.SenderId == userId ? m.ReceiverId : m.SenderId)
            .Select(g => new PartnerRow { PartnerId = g.Key, LastMessageAt = g.Max(m => m.CreatedAt) });

    // A settable class (not a positional record) so EF can keep composing the query after the projection.
    private sealed class PartnerRow
    {
        public Guid PartnerId { get; init; }
        public DateTime LastMessageAt { get; init; }
    }
}
