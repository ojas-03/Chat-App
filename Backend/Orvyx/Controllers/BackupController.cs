using System.ComponentModel.DataAnnotations;
using Orvyx.Common;
using Orvyx.Models.DTOs;
using Orvyx.Services.Interfaces;
using Orvyx.Startup;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;

namespace Orvyx.Controllers;

[Authorize]
[ApiController]
[Route("api/backup")]
[Produces("application/json")]
[EnableRateLimiting(RateLimitPolicies.Backup)]
public sealed class BackupController(IBackupService backupService) : ControllerBase
{
    /// <summary>The backup's key check and record count.</summary>
    [HttpGet]
    [ProducesResponseType<BackupResponse>(StatusCodes.Status200OK)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status404NotFound)]
    public Task<BackupResponse> Get(CancellationToken cancellationToken) =>
        backupService.GetAsync(User.GetUserId(), cancellationToken);

    /// <summary>Creates the backup, or replaces its key check and deletes every record.</summary>
    [HttpPut]
    [ProducesResponseType(StatusCodes.Status204NoContent)]
    [ProducesResponseType<ValidationProblemDetails>(StatusCodes.Status400BadRequest)]
    public async Task<IActionResult> Put(PutBackupRequest request, CancellationToken cancellationToken)
    {
        await backupService.PutAsync(User.GetUserId(), request.KeyCheck, cancellationToken);
        return NoContent();
    }

    /// <summary>Deletes the backup and all its records.</summary>
    [HttpDelete]
    [ProducesResponseType(StatusCodes.Status204NoContent)]
    public async Task<IActionResult> Delete(CancellationToken cancellationToken)
    {
        await backupService.DeleteAsync(User.GetUserId(), cancellationToken);
        return NoContent();
    }

    /// <summary>Appends up to 100 records (each 28 bytes to 16 KiB decoded).</summary>
    [HttpPost("records")]
    [RequestSizeLimit(ValidationLimits.MaxBackupUploadBodyBytes)]
    [ProducesResponseType(StatusCodes.Status204NoContent)]
    [ProducesResponseType<ValidationProblemDetails>(StatusCodes.Status400BadRequest)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status404NotFound)]
    public async Task<IActionResult> AddRecords(UploadBackupRecordsRequest request, CancellationToken cancellationToken)
    {
        await backupService.AddRecordsAsync(User.GetUserId(), request.Records, cancellationToken);
        return NoContent();
    }

    /// <summary>Records after the given id, ascending. Pass NextAfter back as <c>after</c> until it is null.</summary>
    [HttpGet("records")]
    [ProducesResponseType<BackupRecordsPage>(StatusCodes.Status200OK)]
    [ProducesResponseType<ValidationProblemDetails>(StatusCodes.Status400BadRequest)]
    public Task<BackupRecordsPage> GetRecords(
        [FromQuery] long after = 0,
        [FromQuery, Range(1, ValidationLimits.MaxBackupPageSize)] int limit = ValidationLimits.MaxBackupPageSize,
        CancellationToken cancellationToken = default) =>
        backupService.GetRecordsAsync(User.GetUserId(), after, limit, cancellationToken);
}
