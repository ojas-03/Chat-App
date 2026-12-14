using Microsoft.Extensions.Options;
using Orvyx.Common;
using Orvyx.Configuration;
using Orvyx.Models;
using Orvyx.Models.DTOs;
using Orvyx.Models.Entities;
using Orvyx.Repositories.Interfaces;
using Orvyx.Services.Interfaces;

namespace Orvyx.Services;

public sealed class MessageService(
    IMessageRepository messages,
    IUserRepository users,
    IPrekeyRepository prekeys,
    IUnitOfWork unitOfWork,
    IOptions<CloudinaryOptions> cloudinary,
    IChatNotifier notifier) : IMessageService
{
    /// <summary>Upper bound on partners notified about presence or key changes.</summary>
    private const int MaxPartners = 1000;

    public async Task<MessageResponse> SendAsync(
        Guid senderId, Guid receiverId, string? text, string? imageUrl, CancellationToken cancellationToken)
    {
        if (string.IsNullOrWhiteSpace(text))
            text = null;
        imageUrl = string.IsNullOrWhiteSpace(imageUrl) ? null : imageUrl.Trim();

        if (senderId == receiverId)
            throw new BadRequestException("You cannot send a message to yourself.");
        if (text is null && imageUrl is null)
            throw new BadRequestException("A message must contain text or an image.");
        if (text?.Length > ValidationLimits.MessageTextMaxLength)
        {
            throw new BadRequestException(
                $"Message text must not exceed {ValidationLimits.MessageTextMaxLength} characters.");
        }
        if (imageUrl is not null
            && (imageUrl.Length > ValidationLimits.UrlMaxLength
                || !MessageImageUrls.BelongsTo(imageUrl, cloudinary.Value.CloudName, cloudinary.Value.RootFolder, senderId)))
        {
            throw new BadRequestException("Image URL is not one of your uploaded message images.");
        }
        string? recipientFingerprint = null;
        if (text is not null && !EnvelopeHeader.TryReadV2Recipient(text, out recipientFingerprint))
            throw new BadRequestException("Message text must be a version 2 envelope.");
        if (!await users.ExistsAsync(receiverId, cancellationToken))
            throw new NotFoundException("Recipient not found.");


        var message = new Message
        {
            Id = Guid.CreateVersion7(),
            SenderId = senderId,
            ReceiverId = receiverId,
            Text = text,
            ImageUrl = imageUrl,
        };

        // The share lock keeps the recipient from replacing their identity key between the
        // check and the insert.
        await unitOfWork.ExecuteInTransactionAsync(async ct =>
        {
            if (recipientFingerprint is not null)
            {
                var key = await prekeys.GetIdentityKeyForShareAsync(receiverId, ct);
                if (key is null || !string.Equals(IdentityFingerprint.Of(key), recipientFingerprint, StringComparison.Ordinal))
                    throw new RecipientKeysChangedException();
            }

            messages.Add(message);
            await unitOfWork.SaveChangesAsync(ct);
        }, cancellationToken);
        var response = message.ToResponse();
        await notifier.MessageCreatedAsync(response);
        return response;
    }

    public async Task<PagedResponse<MessageResponse>> GetConversationAsync(
        Guid userId, Guid otherUserId, string? cursor, int limit, CancellationToken cancellationToken)
    {
        limit = Math.Clamp(limit, 1, ValidationLimits.MaxPageSize);
        var before = MessageCursor.Parse(cursor);

        // Fetch one extra row to learn whether another page exists.
        var rows = await messages.GetConversationPageAsync(userId, otherUserId, before, limit + 1, cancellationToken);
        var page = rows.Take(limit).ToList();
        var next = rows.Count > limit ? new MessageCursor(page[^1].CreatedAt, page[^1].Id).Encode() : null;

        return new PagedResponse<MessageResponse>(page, next);
    }

    public async Task<PagedResponse<ConversationResponse>> GetConversationsAsync(
        Guid userId, string? cursor, int limit, CancellationToken cancellationToken)
    {
        limit = Math.Clamp(limit, 1, ValidationLimits.MaxPageSize);
        var before = TimestampCursor.Parse(cursor);

        var rows = await messages.GetConversationsAsync(userId, before?.Value, limit + 1, cancellationToken);
        var page = rows.Take(limit).ToList();

        var partnerIds = page.ConvertAll(c => c.PartnerId);
        var summaries = (await users.GetSummariesAsync(partnerIds, cancellationToken)).ToDictionary(u => u.Id);

        var items = page
            .Where(c => summaries.ContainsKey(c.PartnerId))
            .Select(c => new ConversationResponse(summaries[c.PartnerId], c.LastMessageAt))
            .ToList();
        var next = rows.Count > limit ? new TimestampCursor(page[^1].LastMessageAt).Encode() : null;

        return new PagedResponse<ConversationResponse>(items, next);
    }

    public Task<IReadOnlyList<Guid>> GetConversationPartnerIdsAsync(Guid userId, CancellationToken cancellationToken) =>
        messages.GetConversationPartnerIdsAsync(userId, MaxPartners, cancellationToken);
}
