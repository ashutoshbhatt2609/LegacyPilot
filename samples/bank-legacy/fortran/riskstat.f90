! =================================================================
! riskstat - portfolio risk statistics used by the nightly risk run
!   mean_return  : arithmetic mean of n returns
!   std_dev      : sample standard deviation (n-1 denominator)
!   value_at_risk: parametric 1-day VaR at the given z-score
! =================================================================
module riskstat
  implicit none
  private
  public :: mean_return, std_dev, value_at_risk

contains

  double precision function mean_return(r, n)
    integer, intent(in) :: n
    double precision, intent(in) :: r(n)
    integer :: i
    mean_return = 0.0d0
    if (n <= 0) return
    do i = 1, n
      mean_return = mean_return + r(i)
    end do
    mean_return = mean_return / dble(n)
  end function mean_return

  double precision function std_dev(r, n)
    integer, intent(in) :: n
    double precision, intent(in) :: r(n)
    double precision :: m, acc
    integer :: i
    std_dev = 0.0d0
    if (n < 2) return
    m = mean_return(r, n)
    acc = 0.0d0
    do i = 1, n
      acc = acc + (r(i) - m)**2
    end do
    std_dev = sqrt(acc / dble(n - 1))
  end function std_dev

  subroutine value_at_risk(exposure, r, n, z, var, ierr)
    double precision, intent(in)  :: exposure, z
    integer, intent(in)           :: n
    double precision, intent(in)  :: r(n)
    double precision, intent(out) :: var
    integer, intent(out)          :: ierr
    ierr = 0
    var = 0.0d0
    if (n < 2 .or. exposure <= 0.0d0) then
      ierr = 1
      return
    end if
    var = exposure * (z * std_dev(r, n) - mean_return(r, n))
    if (var < 0.0d0) var = 0.0d0
  end subroutine value_at_risk

end module riskstat
