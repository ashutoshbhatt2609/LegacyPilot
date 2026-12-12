      *================================================================*
      * ACCTREC  -  CUSTOMER ACCOUNT MASTER RECORD                     *
      *             SHARED BY MTHEND, FEECALC, INTCALC                 *
      *  MAINT: 1998-03-12  ORIGINAL LAYOUT (RJM)                      *
      *         2004-07-01  ADDED OVERDRAFT COUNTER (KLT)              *
      *================================================================*
       01  ACCOUNT-RECORD.
           05  ACCT-ID                 PIC X(10).
           05  ACCT-TYPE               PIC X(01).
               88  ACCT-CHECKING                 VALUE 'C'.
               88  ACCT-SAVINGS                  VALUE 'S'.
               88  ACCT-LOAN                     VALUE 'L'.
           05  ACCT-STATUS             PIC X(01).
               88  ACCT-ACTIVE                   VALUE 'A'.
               88  ACCT-FROZEN                   VALUE 'F'.
               88  ACCT-CLOSED                   VALUE 'X'.
           05  ACCT-BALANCE            PIC S9(9)V99 COMP-3.
           05  ACCT-BASE-RATE          PIC 9V9999.
           05  ACCT-OPEN-DATE.
               10  ACCT-OPEN-YYYY      PIC 9(4).
               10  ACCT-OPEN-MM        PIC 9(2).
               10  ACCT-OPEN-DD        PIC 9(2).
           05  ACCT-MIN-BALANCE        PIC 9(7)V99.
           05  ACCT-OVERDRAFT-COUNT    PIC 9(3) COMP.
           05  FILLER                  PIC X(10).
