using System.ComponentModel.DataAnnotations;
using Orvyx.Common;

namespace Orvyx.Models.DTOs;

/// <summary>All binary fields are base64url without padding.</summary>
public sealed record PutBackupRequest([Required] string KeyCheck);

public sealed record UploadBackupRecordsRequest(
    [Required, MinLength(1), MaxLength(ValidationLimits.MaxBackupUploadBatch)] IReadOnlyList<string> Records);

public sealed record BackupResponse(string KeyCheck, long RecordCount);

public sealed record BackupRecordDto(long Id, string Ciphertext);

/// <summary>NextAfter is the id to pass as <c>after</c> for the next page, or null when this is the last page.</summary>
public sealed record BackupRecordsPage(IReadOnlyList<BackupRecordDto> Items, long? NextAfter);
