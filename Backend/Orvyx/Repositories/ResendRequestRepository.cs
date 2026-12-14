using Orvyx.Data;
using Orvyx.Models.Entities;
using Orvyx.Repositories.Interfaces;
using Microsoft.EntityFrameworkCore;

namespace Orvyx.Repositories;

public sealed class ResendRequestRepository(AppDbContext dbContext) : IResendRequestRepository
{
    public void Add(ResendRequest request) => dbContext.ResendRequests.Add(request);

    public void Remove(ResendRequest request) => dbContext.ResendRequests.Remove(request);

    public Task<ResendRequest?> FindAsync(Guid messageId, CancellationToken cancellationToken) =>
        dbContext.ResendRequests.FirstOrDefaultAsync(r => r.MessageId == messageId, cancellationToken);

    public async Task<IReadOnlyList<MessageParties>> GetMessagePartiesAsync(
        IReadOnlyCollection<Guid> messageIds, CancellationToken cancellationToken) =>
        await dbContext.Messages.AsNoTracking()
            .Where(m => messageIds.Contains(m.Id))
            .Select(m => new MessageParties(m.Id, m.SenderId, m.ReceiverId))
            .ToListAsync(cancellationToken);

    public async Task<IReadOnlyList<Guid>> GetExistingIdsAsync(
        IReadOnlyCollection<Guid> messageIds, CancellationToken cancellationToken) =>
        await dbContext.ResendRequests.AsNoTracking()
            .Where(r => messageIds.Contains(r.MessageId))
            .Select(r => r.MessageId)
            .ToListAsync(cancellationToken);

    public Task<int> CountOpenAsync(Guid requesterId, DateTime notBefore, CancellationToken cancellationToken) =>
        dbContext.ResendRequests.AsNoTracking()
            .CountAsync(r => r.RequesterId == requesterId && r.UnavailableAt == null && r.CreatedAt > notBefore,
                cancellationToken);

    public async Task<IReadOnlyList<ResendRequest>> GetToFulfilAsync(
        Guid senderId, DateTime notBefore, int max, CancellationToken cancellationToken) =>
        await dbContext.ResendRequests.AsNoTracking()
            .Where(r => r.SenderId == senderId && r.UnavailableAt == null && r.CreatedAt > notBefore)
            .OrderBy(r => r.CreatedAt).ThenBy(r => r.MessageId)
            .Take(max)
            .ToListAsync(cancellationToken);

    public async Task<IReadOnlyList<Guid>> GetUnavailableAsync(
        Guid requesterId, DateTime notBefore, int max, CancellationToken cancellationToken) =>
        await dbContext.ResendRequests.AsNoTracking()
            .Where(r => r.RequesterId == requesterId && (r.UnavailableAt != null || r.CreatedAt <= notBefore))
            .OrderBy(r => r.CreatedAt).ThenBy(r => r.MessageId)
            .Take(max)
            .Select(r => r.MessageId)
            .ToListAsync(cancellationToken);
}
