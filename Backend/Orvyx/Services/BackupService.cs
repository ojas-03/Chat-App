using Microsoft.AspNetCore.WebUtilities;
using Orvyx.Common;
using Orvyx.Models.DTOs;
using Orvyx.Models.Entities;
using Orvyx.Repositories.Interfaces;
using Orvyx.Services.Interfaces;

namespace Orvyx.Services;

public sealed class BackupService(IBackupRepository backups, IUnitOfWork unitOfWork) : IBackupService
{
    public async Task<BackupResponse> GetAsync(Guid userId, CancellationToken cancellationToken)
    {
        var summary = await backups.GetSummaryAsync(userId, cancellationToken) ?? throw NoBackup();
        return new BackupResponse(WebEncoders.Base64UrlEncode(summary.KeyCheck), summary.RecordCount);
    }

    public async Task PutAsync(Guid userId, string keyCheck, CancellationToken cancellationToken)
    {
        var bytes = Decode(keyCheck, "keyCheck");
        if (bytes.Length != ValidationLimits.BackupKeyCheckBytes)
            throw new BadRequestException($"keyCheck must be {ValidationLimits.BackupKeyCheckBytes} bytes.");

        await unitOfWork.ExecuteInTransactionAsync(async ct =>
        {
            var backup = await backups.FindAsync(userId, ct);
            if (backup is null)
            {
                backups.Add(new Backup { UserId = userId, KeyCheck = bytes });
            }
            else
            {
                backup.KeyCheck = bytes;
                await backups.DeleteRecordsAsync(userId, ct);
            }
            await unitOfWork.SaveChangesAsync(ct);
        }, cancellationToken);
    }

    public Task DeleteAsync(Guid userId, CancellationToken cancellationToken) =>
        backups.DeleteAsync(userId, cancellationToken);

    public async Task AddRecordsAsync(Guid userId, IReadOnlyList<string> records, CancellationToken cancellationToken)
    {
        if (records.Count is 0 or > ValidationLimits.MaxBackupUploadBatch)
        {
            throw new BadRequestException(
                $"Send between 1 and {ValidationLimits.MaxBackupUploadBatch} records.");
        }

        var decoded = new List<BackupRecord>(records.Count);
        foreach (var record in records)
        {
            var bytes = Decode(record, "records");
            if (bytes.Length is < ValidationLimits.BackupRecordMinBytes or > ValidationLimits.BackupRecordMaxBytes)
            {
                throw new BadRequestException(
                    $"Each record must be between {ValidationLimits.BackupRecordMinBytes} and {ValidationLimits.BackupRecordMaxBytes} bytes.");
            }
            decoded.Add(new BackupRecord { UserId = userId, Ciphertext = bytes });
        }

        if (!await backups.ExistsAsync(userId, cancellationToken))
            throw NoBackup();

        backups.AddRecords(decoded);
        await unitOfWork.SaveChangesAsync(cancellationToken);
    }

    public async Task<BackupRecordsPage> GetRecordsAsync(
        Guid userId, long after, int limit, CancellationToken cancellationToken)
    {
        if (after < 0)
            throw new BadRequestException("after must not be negative.");
        if (limit is < 1 or > ValidationLimits.MaxBackupPageSize)
            throw new BadRequestException($"limit must be between 1 and {ValidationLimits.MaxBackupPageSize}.");

        // One extra row tells whether another page follows.
        var rows = await backups.GetRecordsAsync(userId, after, limit + 1, cancellationToken);
        var page = rows.Take(limit).ToList();
        var items = page.Select(r => new BackupRecordDto(r.Id, WebEncoders.Base64UrlEncode(r.Ciphertext))).ToList();
        return new BackupRecordsPage(items, rows.Count > limit ? page[^1].Id : null);
    }

    private static byte[] Decode(string? value, string field)
    {
        if (string.IsNullOrEmpty(value))
            throw new BadRequestException($"{field} must not be empty.");

        try
        {
            return WebEncoders.Base64UrlDecode(value);
        }
        catch (FormatException)
        {
            throw new BadRequestException($"{field} must be base64url.");
        }
    }

    private static NotFoundException NoBackup() => new("No backup found.");
}
