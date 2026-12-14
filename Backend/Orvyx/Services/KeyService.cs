using Orvyx.Common;
using Orvyx.Data.Configurations;
using Orvyx.Models.DTOs;
using Orvyx.Models.Entities;
using Orvyx.Repositories.Interfaces;
using Orvyx.Services.Interfaces;

namespace Orvyx.Services;

public sealed class KeyService(
    IPrekeyRepository prekeys,
    IUnitOfWork unitOfWork,
    IMessageService messageService,
    IChatNotifier notifier,
    TimeProvider timeProvider,
    ILogger<KeyService> logger) : IKeyService
{
    public async Task UploadBundleAsync(
        Guid userId, UploadPrekeyBundleRequest request, CancellationToken cancellationToken)
    {
        if (request.OneTimePrekeys.DistinctBy(k => k.KeyId).Count() != request.OneTimePrekeys.Count)
            throw new BadRequestException("One-time prekey ids must be unique.");

        var identityChanged = false;
        var bundleCreated = false;

        try
        {
            await unitOfWork.ExecuteInTransactionAsync(async ct =>
            {
                var bundle = await prekeys.GetBundleForUpdateAsync(userId, ct);

                if (bundle is null)
                {
                    bundle = new PrekeyBundle
                    {
                        Id = Guid.CreateVersion7(),
                        UserId = userId,
                        IdentityPublicKey = request.IdentityPublicKey,
                        SignedPrekey = request.SignedPrekey,
                        SignedPrekeySignature = request.SignedPrekeySignature,
                        SignedPrekeyId = request.SignedPrekeyId,
                    };
                    prekeys.AddBundle(bundle);
                    bundleCreated = true;
                }
                else
                {
                    identityChanged = bundle.IdentityPublicKey != request.IdentityPublicKey;

                    // Prekeys signed for the old identity are useless (and their ids will be reused
                    // by a reinstalled client), so a new identity starts from a clean slate.
                    if (identityChanged)
                        await prekeys.DeleteOneTimePrekeysAsync(bundle.Id, ct);

                    bundle.IdentityPublicKey = request.IdentityPublicKey;
                    bundle.SignedPrekey = request.SignedPrekey;
                    bundle.SignedPrekeySignature = request.SignedPrekeySignature;
                    bundle.SignedPrekeyId = request.SignedPrekeyId;
                }

                prekeys.AddOneTimePrekeys(request.OneTimePrekeys.Select(k => new OneTimePrekey
                {
                    Id = Guid.CreateVersion7(),
                    BundleId = bundle.Id,
                    KeyId = k.KeyId,
                    PublicKey = k.PublicKey,
                }));

                await unitOfWork.SaveChangesAsync(ct);
            }, cancellationToken);
        }
        catch (DuplicateKeyException ex) when (ex.ConstraintName == OneTimePrekeyConfiguration.UniqueKeyIdIndex)
        {
            throw new ConflictException("One or more one-time prekey ids have already been uploaded.", ex);
        }
        catch (DuplicateKeyException ex)
        {
            throw new ConflictException("The prekey bundle was modified concurrently. Please retry.", ex);
        }

        if (identityChanged || bundleCreated)
        {
            var partners = (await messageService.GetConversationPartnerIdsAsync(userId, cancellationToken)).ToList();
            if (identityChanged)
            {
                logger.LogInformation("User {UserId} published a new identity key", userId);
                await notifier.IdentityKeyChangedAsync(userId, partners);
            }

            await notifier.BundlePublishedAsync(userId, partners);
        }
    }

    public async Task RetireBundleAsync(Guid userId, string fingerprint, CancellationToken cancellationToken)
    {
        await unitOfWork.ExecuteInTransactionAsync(async ct =>
        {
            var bundle = await prekeys.GetBundleForUpdateAsync(userId, ct);
            if (bundle is null)
                return;

            bool matches;
            try
            {
                matches = string.Equals(
                    IdentityFingerprint.Of(bundle.IdentityPublicKey), fingerprint, StringComparison.Ordinal);
            }
            catch (FormatException)
            {
                matches = false;
            }

            if (!matches)
                return;

            await prekeys.DeleteOneTimePrekeysAsync(bundle.Id, ct);
            prekeys.RemoveBundle(bundle);
            await unitOfWork.SaveChangesAsync(ct);
            logger.LogInformation("User {UserId} retired their prekey bundle", userId);
        }, cancellationToken);
    }

    public async Task<PrekeyBundleResponse> FetchBundleAsync(Guid targetUserId, CancellationToken cancellationToken)
    {
        var bundle = await prekeys.GetBundleAsync(targetUserId, cancellationToken)
                     ?? throw new NotFoundException("No prekey bundle found for this user.");

        var oneTimePrekey = await prekeys.ConsumeOneTimePrekeyAsync(
            bundle.Id, timeProvider.GetUtcNow().UtcDateTime, cancellationToken);

        if (oneTimePrekey is null)
            logger.LogInformation("User {UserId} has no one-time prekeys left", targetUserId);

        return new PrekeyBundleResponse(
            bundle.IdentityPublicKey,
            bundle.SignedPrekey,
            bundle.SignedPrekeySignature,
            bundle.SignedPrekeyId,
            oneTimePrekey);
    }

    public async Task<PrekeyCountResponse> GetPrekeyCountAsync(Guid userId, CancellationToken cancellationToken) =>
        new(await prekeys.CountUnconsumedAsync(userId, cancellationToken));
}
